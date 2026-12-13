// Mount outside the existing view renderer. Renderer receives only active snapshots.
export function mountCompanySelector(root, context, render) {
  const label = document.createElement('label');
  label.textContent = 'Company ';
  const select = document.createElement('select');
  select.setAttribute('aria-label', 'Company');
  const placeholder = document.createElement('option');
  placeholder.value = ''; placeholder.textContent = 'Select company'; placeholder.disabled = true;
  select.append(placeholder);
  for (const company of context.companies()) {
    const option = document.createElement('option');
    option.value = company.id; option.textContent = company.name;
    select.append(option);
  }
  label.append(select); root.append(label);
  const change = () => context.select(select.value);
  select.addEventListener('change', change);
  const stop = context.observe(state => { select.value = state?.company.id ?? ''; render(state); });
  return () => { stop(); select.removeEventListener('change', change); label.remove(); };
}
