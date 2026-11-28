// Ink imports react-devtools-core only when DEV=true and the package is installed. Bun's bundler
// resolves that import at build time all the same, so tsconfig.json's `paths` points it here and
// the single binary builds without the package.
export default { connectToDevTools() {} }
