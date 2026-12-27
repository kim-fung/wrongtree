"""Records which first-party source files a Python service loads.

Evidence lives only in WRONGTREE_DIR. Anything this module cannot account for is
logged as incomplete, which the reader reports as UNKNOWN.
"""
import hashlib
import importlib.machinery
import importlib.metadata
import importlib.util
import json
import ntpath
import os
import re
import site
import sys
import sysconfig
import threading
import types
import zipimport

__all__ = ["install", "load_entry"]

_LOG_LIMIT = 4 * 1024 * 1024
_OWN_DIRECTORY = os.path.dirname(os.path.realpath(__file__))
_CODE_SUFFIXES = (".py", ".pyw", ".pyc")
_PYTHON_COMMAND = re.compile(r"(?:pyw?|python[\d.]*w?|pypy[\d.]*w?)(?:\.exe)?", re.ASCII | re.IGNORECASE)
_SHELLS = {'sh', 'bash', 'dash', 'zsh', 'cmd', 'cmd.exe', 'powershell.exe', 'pwsh', 'pwsh.exe'}
# Multiprocessing imports these only when it starts a fresh interpreter without this observer.
_SPAWN_MODULES = frozenset("multiprocessing.popen_" + kind for kind in ("spawn_posix", "spawn_win32", "forkserver"))
# Audit events that start a program, with the positions that may name it.
_LAUNCH_EVENTS = {"subprocess.Popen": (0, 1), "os.exec": (0,), "os.posix_spawn": (0,), "os.spawn": (1,)}
_KNOWN_LOADERS = (
    importlib.machinery.SourceFileLoader,
    importlib.machinery.SourcelessFileLoader,
    importlib.machinery.ExtensionFileLoader,
    zipimport.zipimporter,
)

_state = {"installed": False, "entry": None}


def _inside(path, directories):
    path = os.path.normcase(path)
    return any(path == directory or path.startswith(directory.rstrip(os.sep) + os.sep) for directory in directories)


def _library_directories(root):
    standard = {sysconfig.get_path("stdlib"), sysconfig.get_path("platstdlib"), sysconfig.get_config_var("DESTSHARED")}
    standard.discard(None)
    packages = {os.path.join(path, name) for path in standard for name in ("site-packages", "dist-packages")}
    packages.update(filter(None, (sysconfig.get_path("purelib"), sysconfig.get_path("platlib"))))
    for name in ("getsitepackages", "getusersitepackages"):
        found = getattr(site, name, list)()
        packages.update([found] if isinstance(found, str) else found)
    if os.name == "nt":
        standard.add(os.path.join(sys.base_prefix, "DLLs"))
    standard.add(os.path.join(sys.base_prefix, "python%d%d.zip" % sys.version_info[:2]))

    def spellings(paths):
        both = {os.path.normcase(form(path)) for path in paths for form in (os.path.abspath, os.path.realpath)}
        # A library directory that contains the project would hide the project itself.
        return tuple(path for path in both if not _inside(root, (path,)))

    # On Windows getsitepackages() also returns the whole installation prefix.
    return spellings(standard), spellings(
        path for path in packages if os.path.basename(path) in ("site-packages", "dist-packages"))


class _Recorder:
    def __init__(self, log, root="", entry=""):
        self.log = log
        self.entry = entry
        self.standard, self.packages = _library_directories(root) if root else ((), ())
        self.seen = set()
        self.pending = {}
        self.stopped = False
        self.partial = False
        self.reset_lock()
        self.local_copies = set()
        # A non-editable local installation may be a stale copy of project
        # code. Its installed path says nothing about its original checkout.
        try:
            for dist in importlib.metadata.distributions(path=list(self.packages)):
                direct = dist.read_text('direct_url.json')
                if not direct:
                    continue
                origin = json.loads(direct)
                if not origin.get('url', '').startswith('file:') or origin.get('dir_info', {}).get('editable'):
                    continue
                files = dist.files
                if not files:
                    self.incomplete()
                    continue
                for file in files:
                    self.local_copies.add(os.path.normcase(os.path.realpath(dist.locate_file(file))))
        except Exception:
            self.incomplete()

    def reset_lock(self):
        self.lock = threading.RLock()

    def append(self, line):
        with self.lock:
            if self.stopped:
                return
            data = (json.dumps(line) + "\n").encode("ascii")
            try:
                flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_BINARY", 0)
                handle = os.open(self.log, flags, 0o600)
                try:
                    if os.fstat(handle).st_size + len(data) > _LOG_LIMIT:
                        self.stopped = True
                        data = b'{"incomplete": true}\n'
                    if os.write(handle, data) != len(data):
                        raise OSError("Incomplete write")
                finally:
                    os.close(handle)
            except OSError:
                # Losing the whole log reads as UNKNOWN; a partial log could look complete.
                self.stopped = True
                try:
                    os.unlink(self.log)
                except OSError:
                    try:
                        open(self.log, "wb").close()
                    except OSError:
                        pass

    def incomplete(self):
        if not self.partial:
            self.partial = True
            self.append({"incomplete": True})

    def is_library(self, path):
        path = os.path.abspath(path)
        file = os.path.realpath(path)
        if os.path.normcase(file) == os.path.normcase(self.entry):
            return False
        if os.path.normcase(file) in self.local_copies:
            self.incomplete()
            return True
        if os.path.normcase(os.path.dirname(file)) == os.path.normcase(_OWN_DIRECTORY):
            return True
        if _inside(file, self.standard) or _inside(file, self.packages):
            return True
        # Debian links standard library files into /etc. Links from site-packages may reach a worktree.
        return _inside(path, self.standard) and not _inside(path, self.packages)

    def record(self, path, data):
        try:
            file = os.path.realpath(path)
            file.encode("utf-8")
            key = (file, hashlib.sha256(data).hexdigest())
            with self.lock:
                if key not in self.seen:
                    self.append({"file": file, "print": key[1]})
                    self.seen.add(key)
        except Exception:
            self.incomplete()

    def record_unsupported(self, path):
        """Keeps the owner of a file whose source cannot be verified."""
        self.incomplete()
        try:
            with open(path, "rb") as file:
                data = file.read()
        except OSError:
            return
        self.record(path, data)

    def expect(self, code):
        if code is not None:
            self.pending[id(code)] = code
        return code

    def check_execution(self, code):
        if not isinstance(code, types.CodeType) or self.pending.pop(id(code), None) is not None:
            return
        path = code.co_filename
        if code.co_name != "<module>" or path.startswith("<") or not path.lower().endswith(_CODE_SUFFIXES):
            return
        if not self.is_library(path):
            self.incomplete()

    def check_launch(self, candidates):
        for command in candidates:
            if isinstance(command, (list, tuple)):
                command = command[0] if command else None
                quoted = False
            else:
                quoted = isinstance(command, str)
            if command is None:
                continue
            command = os.fsdecode(command)
            if command == sys.executable:
                self.incomplete()
                return
            if quoted:
                match = re.match(r'"([^"]*)"', command)
                if match:
                    command = match.group(1)
                elif not os.path.exists(command):
                    command = command.split(" ")[0]
            if (command == sys.executable or _PYTHON_COMMAND.fullmatch(ntpath.basename(command))
                    or ntpath.basename(command).lower() in _SHELLS):
                self.incomplete()
                return

    def defined_in_library(self, value):
        kind = value if isinstance(value, type) else type(value)
        name = kind.__module__
        if name.partition(".")[0] in sys.stdlib_module_names:
            return True
        file = getattr(sys.modules.get(name), "__file__", None)
        return bool(file) and self.is_library(file)


class _Finder:
    """Asks the other finders, then checks that their loader can be observed."""

    def __init__(self, recorder):
        self.recorder = recorder

    def find_spec(self, fullname, path=None, target=None):
        if fullname in _SPAWN_MODULES:
            self.recorder.incomplete()
        for finder in list(sys.meta_path):
            find = None if finder is self else getattr(finder, "find_spec", None)
            spec = find(fullname, path, target) if find else None
            if spec is not None:
                try:
                    self.check(spec)
                except Exception:
                    self.recorder.incomplete()
                return spec
        return None

    def check(self, spec):
        loader = spec.loader
        if loader is None or isinstance(loader, _KNOWN_LOADERS):
            return
        origin = spec.origin if spec.has_location else None
        if origin and self.recorder.is_library(origin):
            return
        # The execution check covers a wrapped loader that still runs a Python file.
        if self.recorder.defined_in_library(loader) and (not origin or origin.lower().endswith(".py")):
            return
        self.recorder.incomplete()

    def move_first(self):
        finders = sys.meta_path
        if finders and finders[0] is self:
            return
        earlier = finders[:finders.index(self)] if self in finders else finders[:]
        # A project's own finder may already have loaded code before this check.
        if self not in finders or not all(self.recorder.defined_in_library(finder) for finder in earlier):
            self.recorder.incomplete()
        if self in finders:
            finders.remove(self)
        finders.insert(0, self)


def _patch_loaders(recorder):
    source = importlib.machinery.SourceFileLoader
    load_source = source.get_code

    def get_source_code(self, fullname):
        path = self.get_filename(fullname)
        if recorder.is_library(path):
            return recorder.expect(load_source(self, fullname))
        # Compiles the recorded bytes, so cached bytecode is neither read nor written.
        data = self.get_data(path)
        recorder.record(path, data)
        return recorder.expect(self.source_to_code(data, path))

    source.get_code = get_source_code

    def observe(owner, name, location, returns_code):
        original = getattr(owner, name)

        def observed(self, value):
            path = location(self)
            if not recorder.is_library(path):
                recorder.record_unsupported(path)
            result = original(self, value)
            return recorder.expect(result) if returns_code else result

        setattr(owner, name, observed)

    observe(importlib.machinery.SourcelessFileLoader, "get_code", lambda loader: loader.path, True)
    observe(importlib.machinery.ExtensionFileLoader, "create_module", lambda loader: loader.path, False)
    observe(zipimport.zipimporter, "get_code", lambda loader: loader.archive, True)


def _record_loaded(recorder):
    for module in list(sys.modules.values()):
        path = getattr(module, "__dict__", {}).get("__file__")
        if isinstance(path, str) and not recorder.is_library(path):
            recorder.record_unsupported(path)


def install():
    """Starts observation. Call once, before any project code is imported."""
    if _state["installed"]:
        return
    if sys.version_info < (3, 10):
        raise RuntimeError("WrongTree needs Python 3.10 or newer")
    directory = os.environ.get("WRONGTREE_DIR", "")
    service = os.environ.get("WRONGTREE_SERVICE", "")
    if not directory or not re.fullmatch(r"[\w.-]+", service, re.ASCII):
        raise ValueError("Invalid WrongTree observation settings")
    log = os.path.join(os.path.abspath(directory), service + ".python-modules")
    root = os.environ.get("WRONGTREE_ROOT", "")
    entry = os.environ.get("WRONGTREE_ENTRY", "")
    _state.update(installed=True, entry=entry)
    if not (os.path.isabs(root) and os.path.isdir(root) and os.path.isabs(entry) and os.path.isfile(entry)):
        _Recorder(log).incomplete()
        return

    recorder = _Recorder(log, os.path.realpath(root), os.path.realpath(entry))
    finder = _Finder(recorder)
    _record_loaded(recorder)
    _patch_loaders(recorder)
    sys.meta_path.insert(0, finder)
    if hasattr(os, "register_at_fork"):
        os.register_at_fork(after_in_child=recorder.reset_lock)

    def audit(event, args):
        try:
            if event == "exec":
                recorder.check_execution(args[0])
                finder.move_first()
            elif event == "import":
                finder.move_first()
            elif event == 'os.system':
                recorder.incomplete()
            elif event in _LAUNCH_EVENTS:
                recorder.check_launch([args[index] for index in _LAUNCH_EVENTS[event]])
        except Exception:
            recorder.incomplete()

    sys.addaudithook(audit)


def load_entry(name):
    """Loads WRONGTREE_ENTRY as `name`, with its directory first on sys.path."""
    if not _state["installed"]:
        raise RuntimeError("Call wt_imports.install() first")
    entry = _state["entry"]
    if not os.path.isabs(entry) or not entry.lower().endswith(".py") or not os.path.isfile(entry):
        raise ValueError("WRONGTREE_ENTRY must be an absolute path to a Python file")
    directory = os.path.dirname(entry)
    if not sys.path or sys.path[0] != directory:
        sys.path.insert(0, directory)
    loader = importlib.machinery.SourceFileLoader(name, entry)
    spec = importlib.util.spec_from_file_location(name, entry, loader=loader)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        loader.exec_module(module)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return sys.modules.get(name, module)
