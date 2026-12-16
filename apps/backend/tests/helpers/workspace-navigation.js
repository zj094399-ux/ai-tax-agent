export async function enterWorkspaceIfNeeded(page, { workspace, expectedPath, timeout = 30000 }) {
  if (!workspace) return;
  const choice = page.locator(`[data-workspace-option="${workspace}"]`);
  await page.waitForFunction(
    ({ workspaceId, destinationPath }) => (
      window.location.pathname.startsWith(destinationPath)
      || document.querySelector(`[data-workspace-option="${workspaceId}"]`) !== null
    ),
    { workspaceId: workspace, destinationPath: expectedPath },
    { timeout }
  );
  if (!new URL(page.url()).pathname.startsWith(expectedPath)) await choice.click();
}
