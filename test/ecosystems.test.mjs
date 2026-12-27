import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ecosystemMarker, ecosystems } from '../dist/ecosystems.js';

function fixture(t, files = {}) {
  const base = mkdtempSync(join(tmpdir(),'wt-ecosystems-'));
  t.after(() => rmSync(base,{recursive:true,force:true}));
  const dir = join(base,'app');
  mkdirSync(dir);
  for (const [file,text] of Object.entries(files)) writeFileSync(join(dir,file),text);
  return realpathSync.native(dir);
}

const detect = (t, files) => ecosystems(fixture(t,files));
const boot = '<groupId>org.springframework.boot</groupId>';

const positive = [
  ['App.csproj','<Project Sdk="Microsoft.NET.Sdk.Web"></Project>','C#','ASP.NET Core','*.csproj: Microsoft.NET.Sdk.Web'],
  ['App.fsproj','\uFEFF<?xml version="1.0"?>\n<Project><Sdk Name="Microsoft.NET.Sdk.Web" Version="1" /></Project>','F#','ASP.NET Core','*.fsproj: Microsoft.NET.Sdk.Web'],
  ['App.vbproj',`<Project Sdk='Microsoft.NET.Sdk'><ItemGroup><FrameworkReference Include='Microsoft.AspNetCore.App'/></ItemGroup></Project>`,'Visual Basic','ASP.NET Core','*.vbproj: Microsoft.AspNetCore.App'],
  ['go.mod','module secret\nrequire github.com/gin-gonic/gin v1.2.3\n','Go','Gin','go.mod: github.com/gin-gonic/gin'],
  ['go.mod','module secret\r\nrequire (\r\n\tgithub.com/gofiber/fiber/v2 v2.0.0 // secret\r\n)\r\n','Go','Fiber','go.mod: github.com/gofiber/fiber'],
  ['go.mod','module secret\nrequire (\n\t"github.com/labstack/echo/v4" v4.0.0\n)\n','Go','Echo','go.mod: github.com/labstack/echo'],
  ['pom.xml',`<project xmlns="secret"><parent>${boot}<artifactId>spring-boot-starter-parent</artifactId></parent></project>`,'Java','Spring Boot','pom.xml: spring-boot-starter-parent'],
  ['pom.xml',`<project><dependencies><dependency>${boot}<artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>`,'Java','Spring Boot','pom.xml: org.springframework.boot'],
  ['pom.xml',`<project><build><plugins><plugin>${boot}<artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>`,'Java','Spring Boot','pom.xml: spring-boot-maven-plugin'],
  ['build.gradle',"plugins {\n id 'java'\n id 'org.springframework.boot' version '3.0.0' // secret\n}",'Java','Spring Boot','build.gradle: org.springframework.boot'],
  ['build.gradle',"apply plugin: 'java'\ndependencies {\n implementation 'org.springframework.boot:spring-boot-starter-web:3.0.0'\n}",'Java','Spring Boot','build.gradle: org.springframework.boot'],
  ['build.gradle.kts','plugins { java; id("org.springframework.boot") version "3.0.0" }','Java','Spring Boot','build.gradle.kts: org.springframework.boot'],
  ['composer.json','{"require":{"laravel/framework":"secret"}}','PHP','Laravel','composer.json: laravel/framework'],
  ['composer.json','{"require":{"symfony/framework-bundle":"secret"}}','PHP','Symfony','composer.json: symfony/framework-bundle'],
  ['Gemfile','source "https://secret"\ngroup :test do\n gem "rspec"\nend\ngem "rails", "~> 8.0"','Ruby','Rails','Gemfile: rails'],
  ['Cargo.toml','[package]\ndescription = """\n[dependencies]\n"""\n[dependencies]\naxum = "0.8" # secret','Rust','Axum','Cargo.toml: axum'],
  ['Cargo.toml','[dependencies.web]\npackage = "actix-web"\nversion = "4"','Rust','Actix Web','Cargo.toml: actix-web'],
  ['Cargo.toml','[dependencies]\naxum.workspace = true','Rust','Axum','Cargo.toml: axum'],
];

test('direct declarations yield stable labels without copying project text', t => {
  for (const [file,text,language,framework,source] of positive) {
    const folder = fixture(t,{[file]:text});
    const result = ecosystems(folder);
    assert.deepEqual(result.languages,[language],source);
    assert.deepEqual(result.frameworks,[framework],source);
    assert.deepEqual(result.evidence.at(-1),{name:framework,source});
    assert.deepEqual(result.notes,[]);
    assert.doesNotMatch(JSON.stringify(result),/secret|App\./);
    assert.deepEqual(ecosystems(folder,new Set([file.toLowerCase()])),result);
  }
});

test('ambiguous, conditional and commented declarations do not name a framework', t => {
  const dependency = extra => `<dependency>${boot}<artifactId>spring-boot-starter-web</artifactId>${extra}</dependency>`;
  const cases = {
    'App.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.AspNetCore.Http" /></ItemGroup></Project>',
      '<Project Sdk="Microsoft.NET.Sdk.Worker"><!-- <Sdk Name="Microsoft.NET.Sdk.Web"/> --></Project>',
      `<Project><ItemGroup Condition="'$(X)'=='1'"><FrameworkReference Include="Microsoft.AspNetCore.App"/></ItemGroup></Project>`,
      '<Project><Target><ItemGroup><FrameworkReference Include="Microsoft.AspNetCore.App"/></ItemGroup></Target></Project>',
    ],
    'go.mod': [
      'module github.com/gin-gonic/gin\n',
      'module x\nrequire github.com/gin-gonic/gin v1.0.0 // indirect',
      'module x\n// require github.com/gin-gonic/gin v1.0.0',
      'module x\nexclude (\n github.com/labstack/echo v1.0.0\n)\nreplace github.com/gofiber/fiber => ../fiber',
      'module x\nrequire github.com/gin-gonic/gin-contrib v1.0.0',
      'module x\nrequire github.com/labstack/echo/vendor v1.0.0',
    ],
    'pom.xml': [
      `<project><dependencyManagement><dependencies>${dependency('')}</dependencies></dependencyManagement></project>`,
      `<project><profiles><profile><dependencies>${dependency('')}</dependencies></profile></profiles></project>`,
      `<project><dependencies>${dependency('<scope>test</scope>')}${dependency('<optional>true</optional>')}</dependencies></project>`,
      `<project><!-- <dependencies>${dependency('')}</dependencies> --></project>`,
      '<project><dependencies><dependency><groupId>org.springframework</groupId><artifactId>spring-web</artifactId></dependency></dependencies></project>',
    ],
    'build.gradle': [
      "plugins { id 'org.springframework.boot' version '3.0.0' apply false }",
      "/* plugins { id 'org.springframework.boot' } */",
      "subprojects { apply plugin: 'org.springframework.boot' }",
      "def x = '''\nplugins { id 'org.springframework.boot' }\n'''",
      "dependencies { implementation platform('org.springframework.boot:spring-boot-dependencies:3.0.0') }",
      "dependencies { testImplementation 'org.springframework.boot:spring-boot-starter-test' }",
      'plugins { alias(libs.plugins.spring.boot) }',
    ],
    'composer.json': [
      '{"name":"laravel/framework","require-dev":{"laravel/framework":"1"},"suggest":{"symfony/framework-bundle":"1"}}',
      '{"require":{"symfony/console":"1","illuminate/support":"1"}}',
      '{"require":{"laravel/framework":false}}',
      '{"require":[]}',
    ],
    Gemfile: [
      '# gem "rails"',
      '=begin\ngem "rails"\n=end',
      'group :test do\n  gem "rails"\nend',
      'if ENV["X"]\n gem "rails"\nend',
      'gem "rails", group: :test',
      'gem "rails" if ENV["X"]',
      'gem "rails-html-sanitizer"\ngem "railties"',
      'x = <<~TEXT\ngem "rails"\nTEXT',
      '__END__\ngem "rails"',
    ],
    'Cargo.toml': [
      '[package]\nname = "axum"',
      '[dev-dependencies]\naxum = "1"',
      '[workspace.dependencies]\naxum = "1"',
      '[target.\'cfg(unix)\'.dependencies]\naxum = "1"',
      '[dependencies]\naxum = { version = "1", optional = true }',
      '[dependencies.axum]\nversion = "1"\noptional = true',
      '[dependencies.axum]\noptional = false',
      '[dependencies]\naxum = false',
      '[dependencies]\naxum = { package = "other", version = "1" }',
      '[dependencies]\naxum-extra = "1"\n# actix-web = "4"',
      '[package]\ndescription = """\n[dependencies]\naxum = "1"\n"""',
    ],
  };
  for (const [file,texts] of Object.entries(cases)) for (const text of texts) {
    assert.deepEqual(detect(t,{[file]:text}).frameworks,[],`${file}: ${text}`);
  }
});

test('missing evidence is reported rather than guessed', t => {
  const go = detect(t,{'go.mod':'module x','main.go':'import "net/http"'});
  assert.deepEqual(go.languages,['Go']);
  assert.match(go.notes.join(),/cannot show .* net\/http/);
  const gradle = detect(t,{'build.gradle.kts':'plugins { kotlin("jvm"); id("org.springframework.boot") }'});
  assert.deepEqual(gradle.languages,[]);
  assert.deepEqual(gradle.frameworks,['Spring Boot']);
  assert.match(gradle.notes.join(),/language was not inferred/);
  const maven = detect(t,{'pom.xml':'<project><build><plugins><plugin><artifactId>kotlin-maven-plugin</artifactId></plugin></plugins></build></project>'});
  assert.deepEqual(maven.languages,[]);
  assert.match(maven.notes.join(),/Java was not inferred/);
  assert.deepEqual(detect(t,{'main.rs':'use axum;','server.go':'package main'}),{languages:[],frameworks:[],evidence:[],notes:[]});
});

test('malformed, oversized and undecodable manifests stay private and bounded', t => {
  for (const [file,text] of Object.entries({
    'secret.csproj':'<Project Sdk="Microsoft.NET.Sdk.Web"><secret></Project>',
    'pom.xml':'<!DOCTYPE secret><project/>', 'composer.json':'{secret',
    'Cargo.toml':`[dependencies]\naxum = "1"\n#${'x'.repeat(256 * 1024)}`,
    'go.mod':Buffer.from([0xff,0xfe,0]),
  })) {
    const result = detect(t,{[file]:text});
    assert.deepEqual(result.frameworks,[],file);
    assert.equal(result.notes.length,1,file);
    assert.doesNotMatch(JSON.stringify(result),/secret/);
  }
  const deep = '<a>'.repeat(100) + '</a>'.repeat(100);
  assert.match(detect(t,{'pom.xml':`<project>${deep}</project>`}).notes.join(),/Could not parse/);
});

test('hostile repetition finishes promptly', t => {
  const size = 256 * 1024;
  const fill = text => text.repeat(Math.floor(size / text.length));
  const started = performance.now();
  for (const [file,text] of [['build.gradle',fill('/*')],['build.gradle',fill('"""x')],['build.gradle',fill('{')],
    ['Cargo.toml',fill("'''x")],['Cargo.toml',fill('"\\')],['pom.xml',`<project${fill(' ').slice(9)}`],
    ['pom.xml',fill('<!--')],['Gemfile',`gem${fill(' ').slice(4)}x`],['build.gradle',`plugins{id${fill(' ').slice(12)}x`],['Cargo.toml',`[dependencies]\na${fill(' ').slice(20)}x`],['go.mod',`require ${fill(' ').slice(9)}`]]) {
    assert.deepEqual(detect(t,{[file]:text}).frameworks,[]);
  }
  assert.ok(performance.now() - started < 5000);
});

test('linked and non-file manifests are ignored', t => {
  const folder = fixture(t,{'outside':'[dependencies]\naxum = "1"'});
  linkSync(join(folder,'outside'),join(folder,'Cargo.toml'));
  mkdirSync(join(folder,'go.mod'));
  mkdirSync(join(folder,'secret.csproj'));
  let result = ecosystems(folder);
  assert.deepEqual(result.languages,[]);
  assert.equal(result.notes.length,3);
  assert.doesNotMatch(JSON.stringify(result),/secret|outside/);
  rmSync(join(folder,'Cargo.toml'));
  try { symlinkSync(join(folder,'outside'),join(folder,'Cargo.toml'),'file'); }
  catch (error) { if (error.code === 'EPERM') return t.skip('File symlinks are unavailable.'); throw error; }
  result = ecosystems(folder);
  assert.deepEqual(result.languages,[]);
  assert.ok(result.notes.includes('Ignored Cargo.toml: expected a regular file without links.'));
});

test('a supplied listing limits which manifests are inspected', t => {
  const folder = fixture(t,{'Cargo.toml':'[dependencies]\naxum = "1"','App.csproj':'<Project Sdk="Microsoft.NET.Sdk.Web"/>'});
  assert.deepEqual(ecosystems(folder,new Set()),{languages:[],frameworks:[],evidence:[],notes:[]});
  assert.deepEqual(ecosystems(folder,new Set(['cargo.toml'])).frameworks,['Axum']);
  const names = new Set(readdirSync(folder).map(name => name.toLowerCase()));
  assert.deepEqual(ecosystems(folder,names),ecosystems(folder));
  assert.deepEqual(ecosystems(join(folder,'missing'),new Set()).notes,[]);
});

test('several project files are bounded and deterministic', t => {
  const files = Object.fromEntries(['a','b','c','d'].map(name => [`${name}.csproj`,'<Project/>']));
  const result = detect(t,{...files,'e.csproj':'<Project Sdk="Microsoft.NET.Sdk.Web"/>'});
  assert.deepEqual(result.frameworks,[]);
  assert.deepEqual(result.notes,['Only the first 4 .NET project files were checked.']);
});

test('markers accept manifest filenames only', () => {
  for (const name of ['go.mod','pom.xml','build.gradle','build.gradle.kts','composer.json','Gemfile','gemfile','Cargo.toml','App.csproj','app.FSPROJ','x.vbproj']) {
    assert.equal(ecosystemMarker(name),true,name);
  }
  for (const name of ['','.csproj','app.sln','go.work','go.sum','Cargo.lock','composer.lock','main.go','Rakefile','settings.gradle','src/go.mod','src\\App.csproj']) {
    assert.equal(ecosystemMarker(name),false,name);
  }
});
