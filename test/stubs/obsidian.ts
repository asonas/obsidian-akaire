// The real `obsidian` package ships types only, so Vite cannot resolve it.
// Tests alias the module here and replace what they need with vi.mock.
export function requestUrl(): never {
  throw new Error('obsidian.requestUrl is only available inside Obsidian; mock it in the test');
}
