export const signInAgain = () => location.replace('/login?next=' + encodeURIComponent(location.pathname) + location.hash);

async function loadServeUser() {
  const response = await fetch('/api/auth/me');
  if (response.status === 401) {
    signInAgain();
    throw new Error('Sign in required.');
  }
  if (!response.ok) throw new Error('Could not load the signed-in account.');
  const { id } = await response.json();
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Serve returned an invalid account.');
  return String(id);
}

// Importers cannot mount the shell or read account-scoped storage before this resolves.
export const serveUser = await loadServeUser().catch(error => {
  if (error.message !== 'Sign in required.') document.body.textContent = 'Could not load the signed-in account. Reload to try again.';
  throw error;
});
