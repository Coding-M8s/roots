// Single-binary build. Ink's optional devtools module imports `react-devtools-core`
// (not installed; dev-only). Stub it so the compiled binary loads.
const result = await Bun.build({
  entrypoints: ["src/cli/main.tsx"],
  compile: { outfile: "dist/roots" },
  minify: false,
  plugins: [
    {
      name: "stub-devtools",
      setup(b) {
        b.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: "react-devtools-core", namespace: "stub" }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default {};", loader: "js" }));
      },
    },
  ],
});
if (!result.success) {
  for (const l of result.logs) console.error(l);
  process.exit(1);
}
console.log("built dist/roots");
