import { checkVectors } from './vectors.js'
import vectors from './vectors.json'

const failed = checkVectors()
if (failed.length > 0) {
  console.error(`vectors no longer give their bytes: ${failed.join(', ')}`)
  process.exit(1)
}
console.log(`${Object.keys(vectors).length} vectors give their bytes`)
