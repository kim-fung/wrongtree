// Parsing help and rejecting invalid arguments should not load a runtime.
export const scenarios = ['correct', 'misrouted', 'missing'] as const;
export type Scenario = typeof scenarios[number];
export const receiptCommands = ['history','inspect','compare','export','recheck'];
