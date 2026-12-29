import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";

export interface AddonAssetsEnv {
  readonly ASSETS?: { fetch(request: Request): Promise<Response> } | undefined;
}

export const PLATFORMS = ["windows-amd64", "darwin-arm64", "linux-amd64"] as const;

export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_LABELS: Readonly<Record<Platform, string>> = {
  "windows-amd64": "Windows",
  "darwin-arm64": "Mac with an Apple chip",
  "linux-amd64": "Linux",
};

const DOWNLOAD_PATH = /^\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/u;

const assetSchema = Schema.Struct({
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  size: positiveInt,
  path: Schema.String.check(Schema.isPattern(DOWNLOAD_PATH)),
});

const buildsSchema = Schema.Struct({
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  "windows-amd64": Schema.optional(assetSchema),
  "darwin-arm64": Schema.optional(assetSchema),
  "darwin-app": Schema.optional(assetSchema),
  "linux-amd64": Schema.optional(assetSchema),
});

const manifestSchema = Schema.Struct({
  addon: Schema.Struct({ ...assetSchema.fields, version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)) }),
  uploader: buildsSchema,
  installer: Schema.optional(buildsSchema),
});

const decodeManifest = Schema.decodeUnknownOption(manifestSchema);

export type Manifest = typeof manifestSchema.Type;

export type ManifestBuilds = typeof buildsSchema.Type;

export type ManifestAsset = typeof assetSchema.Type;

export function downloadFor(builds: ManifestBuilds, platform: Platform): ManifestAsset | undefined {
  return builds[platform === "darwin-arm64" ? "darwin-app" : platform];
}

function createManifestReader() {
  const byAssets = new WeakMap<NonNullable<AddonAssetsEnv["ASSETS"]>, Map<string, Manifest>>();

  return async (env: AddonAssetsEnv, base: string): Promise<Manifest | null> => {
    const assets = env.ASSETS;

    if (assets === undefined) return null;

    const url = new URL("/downloads/manifest.json", base).href;
    const cached = byAssets.get(assets)?.get(url);

    if (cached !== undefined) return cached;

    try {
      const response = await assets.fetch(new Request(url));
      const parsed = response.status === 200 ? decodeManifest(await response.json()) : Option.none();

      if (Option.isNone(parsed)) return null;

      let entries = byAssets.get(assets);

      if (entries === undefined) {
        entries = new Map();
        byAssets.set(assets, entries);
      }

      if (entries.size >= 16) entries.clear();
      entries.set(url, parsed.value);

      return parsed.value;
    } catch {
      return null;
    }
  };
}

export const readManifest = createManifestReader();
