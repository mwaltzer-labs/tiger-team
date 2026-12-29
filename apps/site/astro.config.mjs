import { defineConfig } from "astro/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  output: "static",
  build: {
    format: "file",
  },
  vite: {
    plugins: [{
      name: "events-client",
      apply: "build",
      enforce: "pre",
      async resolveId(source, importer, options) {
        if (options.ssr || (!importer?.endsWith("?events") && !/\/events-(?:activity|site)\.ts$/u.test(source))) return;
        const module = await this.resolve(source, importer, options);

        if (module && !module.external && !module.id.startsWith("\0") && /\.[cm]?[jt]s$/u.test(module.id)) return { ...module, id: module.id + "?events" };
      },
    }],
    define: {
      "process.env.TIGER_TEAM_SITE_COPY_FILE": JSON.stringify(fileURLToPath(new URL("./src/content/site-copy.md", import.meta.url))),
    },
  },
});
