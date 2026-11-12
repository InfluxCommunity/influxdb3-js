import {expect} from 'chai'
import nock from 'nock' // WARN: nock must be imported before NodeHttpTransport, since it modifies node's http
import NodeHttpTransport from '../../../../src/impl/node/NodeHttpTransport'
import {SendOptions} from '../../../../src/transport'
import {Cancellable, CommunicationObserver} from '../../../../src/results'
import * as http from 'http'
import * as https from 'https'
import sinon from 'sinon'
import {Readable} from 'stream'
import zlib from 'zlib'
import {CLIENT_LIB_VERSION} from '../../../../src/impl/version'
import {waitForCondition} from '../../util/waitForCondition'
import {AddressInfo} from 'net'
import {ConnectionOptions} from '../../../../src'
import {CollectedLogs, collectLogging} from '../../../util'

function sendTestData(
  connectionOptions: ConnectionOptions,
  sendOptions: SendOptions,
  setCancellable?: (cancellable: Cancellable) => void
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('timeouted')), 10000)
    let data = ''
    new NodeHttpTransport(connectionOptions).send('/test', '', sendOptions, {
      next(chunk: any) {
        data += chunk.toString()
      },
      error(error: any) {
        clearTimeout(timeout)
        reject(error)
      },
      complete(): void {
        clearTimeout(timeout)
        resolve(data)
      },
      useCancellable(cancellable: Cancellable) {
        if (setCancellable) setCancellable(cancellable)
      },
    })
  })
}
async function iterateTestData(
  connectionOptions: ConnectionOptions,
  sendOptions: SendOptions
): Promise<string> {
  let data = ''
  for await (const chunk of new NodeHttpTransport(connectionOptions).iterate(
    '/test',
    '',
    sendOptions
  )) {
    data += chunk.toString()
  }
  return data
}
// Nock 15's Fetch-based interceptor cannot preserve GET request bodies.
async function withGetServer(
  handler: http.RequestListener,
  run: (host: string) => Promise<void>
): Promise<void> {
  let requestMethod: string | undefined
  let requestPath: string | undefined
  const server = http.createServer((req, res) => {
    requestMethod = req.method
    requestPath = req.url
    handler(req, res)
  })
  nock.restore()
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const {port} = server.address() as AddressInfo
    await run(`http://127.0.0.1:${port}`)
    expect(requestMethod).equals('GET')
    expect(requestPath).equals('/test')
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    nock.activate()
  }
}

const TEST_URL = 'http://test:8086'

describe('NodeHttpTransport', () => {
  describe('constructor', () => {
    let logs: CollectedLogs
    beforeEach(() => {
      logs = collectLogging.replace()
    })
    afterEach(async () => {
      collectLogging.after()
    })
    it('creates the transport from http url', () => {
      const transport: any = new NodeHttpTransport({
        host: 'http://test:8086',
      })
      expect(transport._defaultOptions).to.deep.equal({
        hostname: 'test',
        port: '8086',
        protocol: 'http:',
      })
      expect(transport._requestApi).to.equal(http.request)
    })
    it('creates the transport from https url', () => {
      const transport: any = new NodeHttpTransport({
        host: 'https://test:8086',
      })
      expect(transport._defaultOptions).to.deep.equal({
        hostname: 'test',
        port: '8086',
        protocol: 'https:',
      })
      expect(transport._requestApi).to.equal(https.request)
    })
    it('creates the transport with _contextPath', () => {
      const transport: any = new NodeHttpTransport({
        host: 'http://test:8086/influx',
      })
      expect(transport._defaultOptions).to.deep.equal({
        hostname: 'test',
        port: '8086',
        protocol: 'http:',
      })
      expect(transport._contextPath).equals('/influx')
    })
    it('creates the transport with _contextPath/', () => {
      const transport: any = new NodeHttpTransport({
        host: 'http://test:8086/influx/',
      })
      expect(transport._defaultOptions).to.deep.equal({
        hostname: 'test',
        port: '8086',
        protocol: 'http:',
      })
      expect(transport._contextPath).equals('/influx')
    })
    it('does not create the transport from other uri', () => {
      expect(
        () =>
          new NodeHttpTransport({
            host: 'other://test:8086',
          })
      ).to.throw()
    })
    it('warn about unsupported /api/v2 context path', () => {
      const transport: any = new NodeHttpTransport({
        host: 'http://test:8086/api/v2',
      })
      // don;t use context path at all
      expect(transport._contextPath).equals('')
      expect(logs.warn).is.deep.equal([
        [
          "Please remove '/api/v2' context path from InfluxDB base url, using http://test:8086 !",
          undefined,
        ],
      ])
    })
    it('ignores undefined values', () => {
      const transport: any = new NodeHttpTransport({
        host: 'http://test:8086',
        timeout: undefined,
      })
      expect(transport._defaultOptions).to.deep.equal({
        hostname: 'test',
        port: '8086',
        protocol: 'http:',
      })
      expect(transport._requestApi).to.equal(http.request)
    })
    it('preserves the target authority for proxy requests', () => {
      const transport: any = new NodeHttpTransport({
        host: 'http://server.example.com',
        proxyUrl: 'http://proxy.example.com:8080',
      })

      expect(transport._headers.Host).to.equal('server.example.com')
    })
    for (const certOption of [
      'serverCertPath',
      'clientCertPath',
      'clientKeyPath',
    ]) {
      for (const proxyUrl of [
        'http://proxy.example.com:8080',
        'https://proxy.example.com:8443',
      ]) {
        it(`rejects ${certOption} together with proxyUrl ${proxyUrl}`, () => {
          expect(
            () =>
              new NodeHttpTransport({
                host: 'https://server.example.com',
                proxyUrl,
                [certOption]: '/non/existent/path.pem',
              })
          ).to.throw(
            'serverCertPath, clientCertPath and clientKeyPath are not supported together with proxyUrl'
          )
        })
      }
    }
    it('accepts proxyUrl without certificate paths', () => {
      expect(
        () =>
          new NodeHttpTransport({
            host: 'https://server.example.com',
            proxyUrl: 'http://proxy.example.com:8080',
          })
      ).to.not.throw()
    })
  })
  describe('send', () => {
    beforeEach(() => {
      nock.disableNetConnect()
    })
    afterEach(() => {
      nock.cleanAll()
      nock.enableNetConnect()
    })
    describe('positive', () => {
      const tests = [
        {
          host: 'http://[2001:db8::1]:8086',
          hostname: '2001:db8::1',
        },
        {
          host: 'https://[2001:db8::1]:3000/api?token=mytoken',
          hostname: '2001:db8::1',
        },
        {
          host: 'https://example.com:3000',
          hostname: 'example.com',
        },
        {
          host: 'http://example.com',
          hostname: 'example.com',
        },
        {
          host: 'http://192.168.0.1:8086',
          hostname: '192.168.0.1',
        },
      ]

      for (const test of tests) {
        it(`passes URL hostname for ${test.host} to the request API`, () => {
          const request = {
            on: sinon.stub().returnsThis(),
            write: sinon.fake(),
            end: sinon.fake(),
          }
          let requestOptions: http.RequestOptions | undefined
          const requestApi = sinon.fake((options: http.RequestOptions) => {
            requestOptions = options
            return request
          })
          const transport: any = new NodeHttpTransport({host: test.host})
          transport._requestApi = requestApi

          transport.send('/test', '', {method: 'GET'})

          expect(requestApi.calledOnce).to.be.true
          expect(requestOptions?.hostname, test.host).to.equal(test.hostname)
        })
      }

      const transportOptions = {
        url: TEST_URL,
        timeout: 100,
      }
      const extraOptions = [
        {},
        {
          token: 'a',
        },
        {cancel: true},
        {
          headers: {
            'accept-encoding': 'gzip',
          },
        },
        {_contextPath: '/context'},
      ]
      for (let i = 0; i < extraOptions.length; i++) {
        const extras = extraOptions[i]
        const responseData = 'yes'
        it(`works with options ${JSON.stringify(extras)}`, async () => {
          const nextFn = sinon.fake()
          const responseStartedFn = sinon.fake()
          await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error('timeouted')),
              10000
            )
            let responseRead = false
            const context = nock(transportOptions.url)
              .post(`${extras._contextPath ?? ''}/test`)
              .reply(() => [
                200,
                new Readable({
                  read(): any {
                    const encode = !!(extras.headers ?? {})['accept-encoding']
                    if (encode) {
                      this.push(
                        responseRead ? null : zlib.gzipSync(responseData)
                      )
                    } else {
                      this.push(responseRead ? null : responseData)
                    }
                    responseRead = true
                  },
                }),
                {
                  'content-encoding': (): string =>
                    (extras.headers ?? {})['accept-encoding'] ?? 'identity',
                },
              ])
              .persist()
            if (extras.token) {
              context.matchHeader('authorization', `Token ${extras.token}`)
            }
            context.matchHeader(
              'User-Agent',
              `influxdb3-js/${CLIENT_LIB_VERSION}`
            )
            let cancellable: any
            new NodeHttpTransport({
              ...extras,
              ...transportOptions,
              host: transportOptions.url + (extras._contextPath ?? ''),
            }).send(
              '/test',
              '',
              {...extras, method: 'POST'},
              {
                responseStarted: responseStartedFn,
                next: nextFn,
                error(error: any) {
                  clearTimeout(timeout)
                  reject(new Error(`No error expected!, but: ${error}`))
                },
                complete(): void {
                  clearTimeout(timeout)
                  resolve()
                },
                useCancellable(toUse: Cancellable): void {
                  cancellable = toUse
                },
              }
            )
            if (extras.cancel) {
              cancellable.cancel()
            }
          }).then(
            () => {
              if (!extras.cancel) {
                expect(nextFn.callCount).equals(1)
                expect(responseStartedFn.callCount).equals(1)
                expect(responseStartedFn.args[0][1]).equals(200)
                expect(nextFn.args[0][0].toString()).to.equal(responseData)
              } else {
                expect(nextFn.callCount).equals(0)
                expect(responseStartedFn.callCount).equals(0)
              }
            },
            (e) => {
              expect.fail(undefined, e, e.toString())
            }
          )
        })
      }
    })
    describe('negative', () => {
      const transportOptions: ConnectionOptions = {
        host: TEST_URL,
        timeout: 100,
      }
      it(`fails silently on server error`, async () => {
        nock(transportOptions.host).get('/test').reply(500, 'not ok')
        expect(
          new NodeHttpTransport(transportOptions).send('/test', '', {
            method: 'GET',
          })
        ).to.not.throw
      })
      it(`fails on server error`, async () => {
        nock(transportOptions.host).get('/test').reply(500, 'not ok')
        await sendTestData(transportOptions, {method: 'GET'})
          .then(() => {
            expect.fail('must not succeed')
          })
          .catch((e) => {
            expect(e).property('statusCode').to.equal(500)
          })
      })
      it(`fails on decoding error`, async () => {
        let responseRead = false
        nock(transportOptions.host)
          .get('/test')
          .reply(() => [
            200,
            new Readable({
              read(): any {
                this.push(responseRead ? null : 'no')
                responseRead = true
              },
            }),
            {
              'content-encoding': 'gzip',
            },
          ])
          .persist()
        await sendTestData(transportOptions, {method: 'GET'})
          .then(() => {
            expect.fail('must not succeed')
          })
          .catch((e) => {
            expect(e).property('message').is.not.equal('must not succeed')
            expect(e.toString()).does.not.include('time') // not timeout
          })
      })
      it(`fails on socket timeout`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await sendTestData(
          {...transportOptions, timeout: 10_000, queryTimeout: 10_000},
          {method: 'GET', timeout: 100}
        )
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`fails on connection timeout`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await sendTestData(
          {...transportOptions, timeout: 10_000},
          {method: 'GET', timeout: 100}
        )
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`fails on response timeout`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await sendTestData({...transportOptions, timeout: 100}, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`passing timeout directly to send function will have highest priority`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await sendTestData(
          {...transportOptions, timeout: 10_000, queryTimeout: 10_000},
          {timeout: 100, method: 'GET'},
          undefined
        )
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`truncates error messages`, async () => {
        let bigMessage = 'this is a big error message'
        while (bigMessage.length < 1001) bigMessage += bigMessage
        nock(transportOptions.host).get('/test').reply(500, bigMessage)
        await sendTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').to.length(1000)
          })
      })
      it(`parses error responses`, async () => {
        let bigMessage = ',"this is a big error message"'
        while (bigMessage.length < 1001) bigMessage += bigMessage
        bigMessage = `{"code":"mc","message":"mymsg","details":[""${bigMessage}]}`
        nock(transportOptions.host)
          .get('/test')
          .reply(400, bigMessage, {'content-type': 'application/json'})
        await sendTestData(transportOptions, {method: 'GET'}).then(
          () => {
            throw new Error('must not succeed')
          },
          (e: any) => {
            expect(e).property('body').to.be.equal(bigMessage)
          }
        )
      })
      it(`uses X-Influxdb-Error header when no body is returned`, async () => {
        const errorMessage = 'this is a header error message'
        nock(transportOptions.host)
          .get('/test')
          .reply(500, '', {'X-Influxdb-Error': errorMessage})
        await sendTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').equals(errorMessage)
          })
      })
      it(`uses X-Influx-Error header when no body is returned`, async () => {
        const errorMessage = 'this is an influx error message'
        nock(transportOptions.host)
          .get('/test')
          .reply(500, '', {'X-Influx-Error': errorMessage})
        await sendTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').equals(errorMessage)
          })
      })
      it(`uses X-Platform-Error-Code header when no body is returned`, async () => {
        const errorMessage = 'this is a platform error code'
        nock(transportOptions.host)
          .get('/test')
          .reply(500, '', {'X-Platform-Error-Code': errorMessage})
        await sendTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').equals(errorMessage)
          })
      })
      it(`is aborted by a signal before response arrives`, async () => {
        let remainingChunks = 2
        const ac = new AbortController()
        nock(transportOptions.host)
          .get('/test')
          .reply(() => [
            200,
            new Readable({
              read(): any {
                remainingChunks--
                if (!remainingChunks) {
                  ac.abort()
                }
                this.push(remainingChunks < 0 ? null : '.')
              },
            }),
          ])
          .persist()
        await sendTestData(transportOptions, {method: 'GET', signal: ac.signal})
          .then((_data) => {
            expect.fail('not expected!')
          })
          .catch((e: any) => {
            expect(e).property('message').to.include('aborted')
          })
      })
    })
    describe('cancelled', () => {
      const transportOptions: ConnectionOptions = {
        host: TEST_URL,
        timeout: 100,
      }
      it(`is cancelled before the response arrives`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'yes']
          })
          .persist()
        await sendTestData(
          {...transportOptions, timeout: 1000},
          {method: 'GET'},
          (cancellable) => cancellable.cancel()
        )
          .then((data) => {
            expect(data).to.equal('')
          })
          .catch((e) => {
            throw e
          })
      })
      it(`is canceled after reading the second chunk`, async () => {
        let cancellable: any
        let remainingChunks = 2
        nock(transportOptions.host)
          .get('/test')
          .reply(
            200,
            () =>
              new Readable({
                read(): any {
                  remainingChunks--
                  if (!remainingChunks) {
                    cancellable.cancel()
                  }
                  this.push(remainingChunks < 0 ? null : '.')
                },
              })
          )
          .persist()
        await sendTestData(
          {...transportOptions, timeout: 10000},
          {method: 'GET'},
          (toSet) => (cancellable = toSet)
        )
          .then((data) => {
            expect(data).to.equal('')
          })
          .catch((e) => {
            throw e
          })
      })
    })
  })
  describe('send.backpressure', () => {
    let server: http.Server
    let url = ''
    before(async () => {
      nock.restore()
      await new Promise<void>((resolve) => {
        server = http.createServer()
        server.listen(() => {
          const addr = server.address() as AddressInfo
          let address = addr.address
          if (address === '::') {
            address = 'localhost'
          }
          url = `http://${address}:${addr.port}`
          resolve()
        })
      })
    })
    after(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      nock.activate()
    })
    afterEach(async () => {
      server.removeAllListeners('request')
    })

    it(`it throws an error when paused and useResume is not set`, async () => {
      server.on('request', async (_req, res) => {
        res.setHeader('content-type', 'application/csv')
        res.writeHead(200)
        const writeUntilFull = () => {
          while (res.write('.'));
        }
        writeUntilFull()
        res.once('drain', () => {
          res.write('.')
          res.end()
        })
      })
      const observer: CommunicationObserver<Uint8Array> = {
        next(_chunk: Uint8Array) {
          // do not receive more than 1 chunk, but still
          // there is no useResume callback!
          return false
        },
        error() {},
        complete(): void {},
      }
      const spy = sinon.spy(observer)

      new NodeHttpTransport({host: url, timeout: 10000}).send(
        '/test',
        '',
        {
          method: 'GET',
        },
        spy
      )
      // wait for error being called
      await waitForCondition(() => spy.error.callCount === 1)
      expect(spy.next.callCount).equals(1)
      expect(spy.error.getCall(0).args[0]?.message).contains(
        'useResume is not configured!'
      )
    })

    it(`is paused after the first chunk, then cancelled`, async () => {
      let cancellable: Cancellable | undefined
      let resume: () => void | undefined

      server.on('request', async (_req, res) => {
        res.setHeader('content-type', 'application/csv')
        res.writeHead(200)
        const writeUntilFull = () => {
          while (res.write('.'));
        }
        writeUntilFull()
        res.once('drain', () => res.end())
      })
      const observer: CommunicationObserver<Uint8Array> = {
        next(_chunk: Uint8Array) {
          return false // do not receive more than 1 chunk
        },
        error() {},
        complete(): void {},
        useCancellable(c: Cancellable) {
          cancellable = c
        },
        useResume(r) {
          resume = r
        },
      }
      const spy = sinon.spy(observer)

      new NodeHttpTransport({host: url, timeout: 10000}).send(
        '/test',
        '',
        {
          method: 'GET',
        },
        spy
      )
      // wait for resume/cancellable hooks to be wired (can be slower under CI load)
      await waitForCondition(
        () => cancellable && resume,
        'resume and cancellable are set',
        1000
      )
      expect(spy.next.callCount).equals(1)
      cancellable?.cancel()
      await waitForCondition(
        () => spy.complete.callCount == 1,
        'response is completed after cancel',
        500
      )
    }).timeout(3_000)
    it(`is paused after the second chunk and then read fully`, async () => {
      let resume: (() => void) | undefined
      let chunkNumber = 0

      server.on('request', async (_req, res) => {
        res.setHeader('content-type', 'application/csv')
        res.writeHead(200)
        const writeUntilFull = () => {
          while (res.write('.'));
        }
        writeUntilFull()
        res.once('drain', () => {
          writeUntilFull()
        })
        res.once('drain', () => {
          res.write('.')
          res.end()
        })
      })
      const observer: CommunicationObserver<Uint8Array> = {
        next(_chunk: Uint8Array) {
          return ++chunkNumber === 2 ? false : undefined // pause at 2nd chunk
        },
        error() {},
        complete(): void {},
        useResume(r) {
          resume = r
        },
      }
      const spy = sinon.spy(observer)

      new NodeHttpTransport({host: url, timeout: 10000}).send(
        '/test',
        '',
        {
          method: 'GET',
        },
        spy
      )
      // wait for useResume being called
      await waitForCondition(() => resume, 'resume callback is set')
      expect(spy.next.callCount).equals(2)
      expect(resume).is.not.null
      if (resume) resume()
      await waitForCondition(
        () => spy.complete.callCount === 1,
        'response is fully read',
        500
      )
      expect(spy.next.callCount).is.greaterThan(2)
    })
  })
  describe('iterate', () => {
    beforeEach(() => {
      nock.disableNetConnect()
    })
    afterEach(() => {
      nock.cleanAll()
      nock.enableNetConnect()
    })
    describe('positive', () => {
      const transportOptions = {
        url: TEST_URL,
        timeout: 100,
      }
      const extraOptions = [
        {},
        {
          token: 'a',
          expectAuthorizationHeaderValue: 'Token a',
        },
        {
          token: 'a',
          authScheme: 'Bearer',
          expectAuthorizationHeaderValue: 'Bearer a',
        },
        {
          headers: {
            'accept-encoding': 'gzip',
          },
        },
        {_contextPath: '/context'},
      ]
      for (let i = 0; i < extraOptions.length; i++) {
        const extras = extraOptions[i]
        const responseData = 'yes'
        it(`works with options ${JSON.stringify(extras)}`, async () => {
          let responseRead = false
          const context = nock(transportOptions.url)
            .post(`${extras._contextPath ?? ''}/test`)
            .reply(() => [
              200,
              new Readable({
                read(): any {
                  const encode = !!(extras.headers ?? {})['accept-encoding']
                  if (encode) {
                    this.push(responseRead ? null : zlib.gzipSync(responseData))
                  } else {
                    this.push(responseRead ? null : responseData)
                  }
                  responseRead = true
                },
              }),
              {
                'content-encoding': (): string =>
                  (extras.headers ?? {})['accept-encoding'] ?? 'identity',
              },
            ])
            .persist()
          if (extras.token) {
            context.matchHeader(
              'authorization',
              extras.expectAuthorizationHeaderValue
            )
          }
          context.matchHeader(
            'User-Agent',
            `influxdb3-js/${CLIENT_LIB_VERSION}`
          )
          const transport = new NodeHttpTransport({
            ...extras,
            ...transportOptions,
            host: transportOptions.url + (extras._contextPath ?? ''),
          })
          try {
            let result = ''
            let resultAppended = 0
            const iterable = transport.iterate('/test', '', {
              ...extras,
              method: 'POST',
            })
            for await (const data of iterable) {
              result += data.toString()
              resultAppended++
            }
            expect(resultAppended).equals(1)
            expect(result).to.equal(responseData)
          } catch (e) {
            expect.fail(e?.toString())
          }
        })
      }
    })
    describe('negative', () => {
      const transportOptions: ConnectionOptions = {
        host: TEST_URL,
        timeout: 100,
      }
      it(`fails on server error`, async () => {
        nock(transportOptions.host).get('/test').reply(500, 'not ok')
        await iterateTestData(transportOptions, {method: 'GET'})
          .then(() => {
            expect.fail('must not succeed')
          })
          .catch((e) => {
            expect(e).property('statusCode').to.equal(500)
          })
      })
      it(`fails on decoding error`, async () => {
        let responseRead = false
        nock(transportOptions.host)
          .get('/test')
          .reply(() => [
            200,
            new Readable({
              read(): any {
                this.push(responseRead ? null : 'no')
                responseRead = true
              },
            }),
            {
              'content-encoding': 'gzip',
            },
          ])
          .persist()
        await iterateTestData(transportOptions, {method: 'GET'})
          .then(() => {
            expect.fail('must not succeed')
          })
          .catch((e) => {
            expect(e).property('message').is.not.equal('must not succeed')
            expect(e.toString()).does.not.include('time') // not timeout
          })
      })
      it(`fails on connection timeout`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await iterateTestData(
          {...transportOptions, timeout: 100},
          {method: 'GET'}
        )
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`fails on response timeout`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await iterateTestData(
          {...transportOptions, timeout: 100},
          {method: 'GET'}
        )
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`passing timeout directly to iterate function`, async () => {
        nock(transportOptions.host)
          .get('/test')
          .reply(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            return [200, 'ok']
          })
        await iterateTestData(
          {...transportOptions, timeout: 10_000, queryTimeout: 10_000},
          {method: 'GET', timeout: 100}
        )
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e) => {
            expect(e.toString()).to.include('timed')
          })
      })
      it(`truncates error messages`, async () => {
        let bigMessage = 'this is a big error message'
        while (bigMessage.length < 1001) bigMessage += bigMessage
        nock(transportOptions.host).get('/test').reply(500, bigMessage)
        await iterateTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').to.length(1000)
          })
      })
      it(`parses error responses`, async () => {
        let bigMessage = ',"this is a big error message"'
        while (bigMessage.length < 1001) bigMessage += bigMessage
        bigMessage = `{"code":"mc","message":"mymsg","details":[""${bigMessage}]}`
        nock(transportOptions.host)
          .get('/test')
          .reply(400, bigMessage, {'content-type': 'application/json'})
        await iterateTestData(transportOptions, {method: 'GET'}).then(
          () => {
            throw new Error('must not succeed')
          },
          (e: any) => {
            expect(e).property('body').to.be.equal(bigMessage)
          }
        )
      })
      it(`uses X-Influxdb-Error header when no body is returned`, async () => {
        const errorMessage = 'this is a header error message'
        nock(transportOptions.host)
          .get('/test')
          .reply(500, '', {'X-Influxdb-Error': errorMessage})
        await iterateTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').equals(errorMessage)
          })
      })
      it(`uses X-Influx-Error header when no body is returned`, async () => {
        const errorMessage = 'this is an influx error message'
        nock(transportOptions.host)
          .get('/test')
          .reply(500, '', {'X-Influx-Error': errorMessage})
        await iterateTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').equals(errorMessage)
          })
      })
      it(`uses X-Platform-Error-Code header when no body is returned`, async () => {
        const errorMessage = 'this is a platform error code'
        nock(transportOptions.host)
          .get('/test')
          .reply(500, '', {'X-Platform-Error-Code': errorMessage})
        await iterateTestData(transportOptions, {method: 'GET'})
          .then(() => {
            throw new Error('must not succeed')
          })
          .catch((e: any) => {
            expect(e).property('body').equals(errorMessage)
          })
      })
      it(`is aborted by a signal before the whole response arrives`, async () => {
        let remainingChunks = 2
        const ac = new AbortController()
        nock(transportOptions.host)
          .get('/test')
          .reply(() => [
            200,
            new Readable({
              read(): any {
                remainingChunks--
                if (!remainingChunks) {
                  ac.abort()
                }
                this.push(remainingChunks < 0 ? null : '.')
              },
            }),
          ])
          .persist()
        await iterateTestData(transportOptions, {
          method: 'GET',
          signal: ac.signal,
        })
          .then((_data) => {
            expect.fail('not expected!')
          })
          .catch((e: any) => {
            expect(e).property('message').to.include('aborted')
          })
      })
    })
  })

  describe('request', () => {
    beforeEach(() => {
      nock.disableNetConnect()
    })
    afterEach(() => {
      nock.cleanAll()
      nock.enableNetConnect()
    })
    const transportOptions: ConnectionOptions = {
      host: TEST_URL,
      timeout: 100,
    }
    ;(
      [
        [null, ''],
        ['', ''],
        ['a', 'a'],
        [{yes: true}, '{"yes":true}'],
      ] as Array<Array<any>>
    ).forEach((pair, i) => {
      it(`returns string response ${i}`, async () => {
        let body = ''
        await withGetServer(
          (req, res) => {
            req.on('data', (chunk) => (body += chunk.toString()))
            req.on('end', () => {
              res.setHeader('content-type', 'text/plain')
              res.write('.')
              res.end('.')
            })
          },
          async (host) => {
            const retVal = await new NodeHttpTransport({
              ...transportOptions,
              host,
              timeout: 10000,
            }).request('/test', pair[0], {
              method: 'GET',
              headers: {'content-type': 'text/plain'},
            })
            expect(retVal).equals('..')
          }
        )
        expect(body).equals(pair[1])
      })
    })
    ;(
      [
        [{yes: true}, {yes: true}, 'application/json'],
        // eslint-disable-next-line no-undef
        ['abcd', Buffer.from('abcd'), 'application/binary'],
      ] as Array<Array<any>>
    ).forEach((pair) => {
      it(`returns ${pair[2]} response`, async () => {
        await withGetServer(
          (req, res) => {
            res.setHeader('content-type', pair[2])
            req.pipe(res)
          },
          async (host) => {
            const retVal = await new NodeHttpTransport({
              ...transportOptions,
              host,
              timeout: 10000,
            }).request('/test', pair[0], {
              method: 'GET',
              headers: {'content-type': pair[2]},
            })
            expect(retVal).deep.equals(pair[1])
          }
        )
      })
    })
    it(`return text even without explicit request headers `, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(200, '..', {
          'content-type': 'application/text',
        })
        .persist()
      const data = await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      }).request('/test', '', {
        method: 'GET',
      })
      expect(data).equals('..')
    })
    it(`returns response headers and status code `, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(202, '', {
          'content-type': 'application/text',
          'custom-header': 'custom-val',
        })
        .persist()
      let responseCustomHeader: string | undefined
      let responseStatus: number | undefined
      const data = await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      }).request(
        '/test',
        '',
        {
          method: 'GET',
        },
        (headers, status) => {
          responseCustomHeader = String(headers['custom-header'])
          responseStatus = status
        }
      )
      expect(data).equals('')
      expect(responseCustomHeader).equals('custom-val')
      expect(responseStatus).equals(202)
    })
    it(`return text for CSV response`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(200, '..', {
          'content-type': 'application/csv',
        })
        .persist()
      const data = await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      }).request('/test', '', {
        method: 'GET',
      })
      expect(data).equals('..')
    })
    it(`fails on invalid json`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(200, '..', {
          'content-type': 'application/json',
        })
        .persist()
      await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      })
        .request('/test', '', {
          method: 'GET',
          headers: {'content-type': 'application/json'},
        })
        .then(
          () => expect.fail(`exception shall be thrown because of wrong JSON`),
          () => true // OK that it fails
        )
    })
    it(`does not follow redirects OOTB`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(301, '..', {
          location: '/redirected',
        })
        .persist()
      await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      })
        .request('/test', '', {
          method: 'GET',
          headers: {'content-type': 'application/json'},
        })
        .then(
          () => expect.fail(`exception shall be thrown because of redirect`),
          () => true // OK that it fails
        )
    })
    it(`can be configured to follow redirects`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(301, '..', {
          location: '/redirected',
        })
        .get('/redirected')
        .reply(200, 'OK', {'content-type': 'text/plain'})
        .persist()
      const data = await new NodeHttpTransport({
        ...transportOptions,
        transportOptions: {
          'follow-redirects': require('follow-redirects'),
        },
        timeout: 10000,
      }).request('/test', '', {
        method: 'GET',
      })
      expect(data).equals('OK')
    })
    it(`fails on communication error`, async () => {
      await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      })
        .request('/test', '', {
          method: 'GET',
          headers: {'content-type': 'application/json'},
        })
        .then(
          () =>
            expect.fail(
              `exception shall be thrown because of communication error`
            ),
          () => true // OK that it fails
        )
    })
    it(`return undefined when empty JSON message is received`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(200, '', {
          'content-type': 'application/json',
        })
        .persist()
      const data = await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      }).request('/test', '', {
        method: 'GET',
      })
      expect(data).equals(undefined)
    })
    it(`return undefined with 204 status code`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(204, 'whatever it is', {
          'content-type': 'text/plain',
        })
        .persist()
      const data = await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
      }).request('/test', '', {
        method: 'GET',
      })
      expect(data).equals(undefined)
    })
    it(`uses custom headers set to transport`, async () => {
      let extra: any
      nock(transportOptions.host)
        .get('/test')
        .reply(
          200,
          (request: Request) => {
            extra = request.headers.get('extra')
            return '..'
          },
          {
            'content-type': 'application/csv',
          }
        )
        .persist()
      const data = await new NodeHttpTransport({
        ...transportOptions,
        timeout: 10000,
        headers: {
          extra: 'yes',
        },
      }).request('/test', '', {
        method: 'GET',
      })
      expect(data).equals('..')
      expect(extra).equals('yes')
    })
    it(`passing timeout directly to request function`, async () => {
      nock(transportOptions.host)
        .get('/test')
        .reply(async () => {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          return [200]
        })
        .persist()
      const transport = new NodeHttpTransport({
        ...transportOptions,
        timeout: 10_000,
      })
      try {
        await transport.request(
          '/test',
          '',
          {
            method: 'GET',
            timeout: 100,
          },
          undefined
        )
        expect.fail('must not succeed')
      } catch (e: any) {
        expect(e.toString()).to.include('timed')
      }
    })
  })
  describe('getErrorMessageHeader', () => {
    const transport = new NodeHttpTransport({host: TEST_URL}) as any

    it('returns empty string if headers are undefined or null', () => {
      expect(transport.getErrorMessageHeader(undefined)).to.equal('')
      expect(transport.getErrorMessageHeader(null)).to.equal('')
    })

    it('returns empty string when no error header exists', () => {
      expect(transport.getErrorMessageHeader({})).to.equal('')
      expect(
        transport.getErrorMessageHeader({'content-type': 'application/json'})
      ).to.equal('')
    })

    it('extracts x-platform-error-code header (case-insensitive)', () => {
      expect(
        transport.getErrorMessageHeader({
          'x-platform-error-code': 'err-platform',
        })
      ).to.equal('err-platform')
      expect(
        transport.getErrorMessageHeader({
          'X-Platform-Error-Code': 'err-platform',
        })
      ).to.equal('err-platform')
    })

    it('extracts x-influx-error header (case-insensitive)', () => {
      expect(
        transport.getErrorMessageHeader({
          'x-influx-error': 'err-influx',
        })
      ).to.equal('err-influx')
      expect(
        transport.getErrorMessageHeader({
          'X-Influx-Error': 'err-influx',
        })
      ).to.equal('err-influx')
    })

    it('extracts x-influxdb-error header (case-insensitive)', () => {
      expect(
        transport.getErrorMessageHeader({
          'x-influxdb-error': 'err-influxdb',
        })
      ).to.equal('err-influxdb')
      expect(
        transport.getErrorMessageHeader({
          'X-Influxdb-Error': 'err-influxdb',
        })
      ).to.equal('err-influxdb')
      expect(
        transport.getErrorMessageHeader({
          'X-InfluxDb-Error': 'err-influxdb',
        })
      ).to.equal('err-influxdb')
    })

    it('handles header priority when multiple error headers are present', () => {
      expect(
        transport.getErrorMessageHeader({
          'x-platform-error-code': 'err-platform',
          'x-influx-error': 'err-influx',
        })
      ).to.equal('err-influx')

      expect(
        transport.getErrorMessageHeader({
          'x-platform-error-code': 'err-platform',
          'x-influx-error': 'err-influx',
          'x-influxdb-error': 'err-influxdb',
        })
      ).to.equal('err-influxdb')
    })

    it('handles array values in headers', () => {
      expect(
        transport.getErrorMessageHeader({
          'x-influxdb-error': ['error1', 'error2'],
        })
      ).to.equal('error1,error2')
    })
  })
})
