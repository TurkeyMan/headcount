// Pull request numbers are repository-local. Qualify them when project context is ambiguous.
export function prRefLabel(repository: string, number: number, linked: string[], known: string[]) {
  const repo = repository.toLowerCase();
  const own = [...new Set(linked.map(r => r.toLowerCase()))];
  if (own.length === 1 && own[0] === repo) return `#${number}`;
  const name = repo.split('/')[1] ?? repo;
  const clash = [...known, ...own].some(r => r.toLowerCase() !== repo && r.toLowerCase().split('/')[1] === name);
  return `${clash ? repo : name}#${number}`;
}
