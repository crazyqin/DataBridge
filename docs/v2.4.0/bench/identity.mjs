// Mock of the identity service: every token belongs to the staff number in BENCH_STAFF, one the API's access policy allows.
import { createServer } from 'node:http'
createServer((request, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify({ code: 200, data: { state: 'A', staffCode: process.env.BENCH_STAFF } }))
}).listen(18700, '127.0.0.1')
