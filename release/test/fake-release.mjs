// A stand-in for GitHub, for the installer's offline tests. Serves the directory given:
//   /releases/download/v<version>/<file>   <root>/releases/download/v<version>/<file>
//   /releases/latest/download/<file>       a 302 to the version named in <root>/latest, as GitHub
//                                          answers for its newest release; 404 when there is none
//   /channels/<name>                       <root>/channels/<name>
// Prints the port it listens on (on 127.0.0.1), then serves until killed.
//
//   node release/test/fake-release.mjs <root> [port]

import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, normalize } from 'node:path'

const [root, port = '0'] = process.argv.slice(2)
if (!root) {
  console.error('usage: node fake-release.mjs <root> [port]')
  process.exit(1)
}

const server = createServer((request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname))
  const latest = /^\/releases\/latest\/download\/([^/]+)$/.exec(path)
  if (latest) {
    const marker = join(root, 'latest')
    if (!existsSync(marker)) return void response.writeHead(404).end('Not Found')
    const version = readFileSync(marker, 'utf8').trim()
    return void response
      .writeHead(302, { location: `/releases/download/v${version}/${latest[1]}` })
      .end()
  }
  const file = join(root, path)
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
    return void response.writeHead(404).end('Not Found')
  }
  response.writeHead(200, { 'content-type': 'application/octet-stream' })
  createReadStream(file).pipe(response)
})

server.listen(Number(port), '127.0.0.1', () => {
  console.log(server.address().port)
})
