/** Keep HTTP metadata aligned with the main document after client-side navigation. */
export function trackDocumentResponse<T extends { request(): { isNavigationRequest(): boolean }; frame(): unknown }>(page: {
  mainFrame(): unknown;
  on(event: 'response', listener: (response: T) => void): unknown;
  off(event: 'response', listener: (response: T) => void): unknown;
}) {
  let latest: T | undefined;
  const listener = (response: T) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) latest = response;
  };
  page.on('response', listener);
  return { current: () => latest, dispose: () => { page.off('response', listener); } };
}
