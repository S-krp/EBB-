export function httpNoticeUrl(value: unknown, base?: string): URL | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  try {
    const url = new URL(value, base);
    if (url.protocol === "http:" || url.protocol === "https:") return url;
  } catch {
    return;
  }
}
