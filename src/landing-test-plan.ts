// Only fold npm commands whose entire script is an ordinary, argument-free
// suite invocation. Hooks and other commands keep the npm lifecycle.
export function directNpmTests(scripts: Record<string, unknown> | undefined): string[] | undefined {
  if (typeof scripts?.test !== 'string' || Object.hasOwn(scripts, 'pretest') || Object.hasOwn(scripts, 'posttest'))
    return undefined;

  const files: string[] = [];
  for (let command of scripts.test.split(' && ')) {
    const alias = /^npm run (test:[\w-]+)$/.exec(command)?.[1];
    if (alias) {
      if (Object.hasOwn(scripts, 'pre' + alias) || Object.hasOwn(scripts, 'post' + alias)) return undefined;
      const script = scripts[alias];
      if (typeof script !== 'string') return undefined;
      command = script;
    }
    const file = /^node --disable-warning=ExperimentalWarning test\/([\w-][\w.-]*\.ts)$/.exec(command)?.[1];
    if (!file || files.includes(file)) return undefined;
    files.push(file);
  }
  return files;
}
