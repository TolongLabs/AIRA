// The journey's model provider: an OpenAI-compatible route on the installation's own network. It answers one fixed
// text and writes one line per request, without the request's content.
import { createServer } from 'node:http'

const expected = 'Bearer ' + process.env.JOURNEY_KEY

createServer((request, response) => {
  request.resume()
  request.on('end', () => {
    const auth = request.headers.authorization === expected
    const route = request.method === 'POST' && request.url === '/v1/chat/completions'
    console.log(JSON.stringify({ call: route, auth }))
    response.writeHead(!route ? 404 : auth ? 200 : 401, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Journeyreplytext' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    )
  })
}).listen(8080, () => console.log(JSON.stringify({ listening: true })))
