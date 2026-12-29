export interface PublicFeedClient<T> {
  readonly path: string;
  readonly decode: <Input>(input: Input) => T | null;
}

export async function loadPublicFeed<T>(feed: PublicFeedClient<T>): Promise<T | null> {
  try {
    const response = await fetch(feed.path, { headers: { Accept: "application/json" } });

    if (!response.ok) return null;
    const payload: unknown = JSON.parse(await response.text());

    return feed.decode(payload);
  } catch {
    return null;
  }
}
