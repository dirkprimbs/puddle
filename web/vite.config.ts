import { defineConfig } from "vite";

export default defineConfig({
  base: "/puddle/",
  server: {
    port: 5199,
    // shared/ (wire format, word lists) lives next to web/
    fs: { allow: [".."] },
  },
});
