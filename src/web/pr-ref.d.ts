export function prRefLabel(repository: string, number: number, linked?: string[], known?: string[]): string;
export function resolvePrRepo(text: string, repos?: string[]): string | null;
export function withPrContext<T>(ticket: { pr_repo?: string | null; items?: { id: number }[] } | null | undefined, render: () => T): T;
