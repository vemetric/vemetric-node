import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vemetric } from '../src/index';
import { version } from '../package.json';

describe('Vemetric', () => {
  const mockToken = 'test-token';
  const mockHost = 'https://test.vemetric.local';

  describe('constructor', () => {
    it('should throw if token is missing or too short', () => {
      expect(() => new Vemetric({ token: '' })).toThrow('Please provide your Public Token.');
      expect(() => new Vemetric({ token: 'ab' })).toThrow('Please provide your Public Token.');
    });

    it('should throw if timeout is not a positive finite number', () => {
      expect(() => new Vemetric({ token: mockToken, timeout: 0 })).toThrow('Timeout must be a positive number.');
      expect(() => new Vemetric({ token: mockToken, timeout: -100 })).toThrow('Timeout must be a positive number.');
      expect(() => new Vemetric({ token: mockToken, timeout: Number.NaN })).toThrow(
        'Timeout must be a positive number.',
      );
      expect(() => new Vemetric({ token: mockToken, timeout: Number.POSITIVE_INFINITY })).toThrow(
        'Timeout must be a positive number.',
      );
    });
  });

  describe('unit tests (mocked fetch)', () => {
    let vemetric: Vemetric;
    let fetchSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
      vemetric = new Vemetric({
        token: mockToken,
        host: mockHost,
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    describe('trackEvent', () => {
      it('should send correct request with event data', async () => {
        const eventName = 'test_event';
        const userIdentifier = 'user123';
        const userDisplayName = 'John Doe';
        const eventData = { test: 'data' };
        const userData = {
          set: { name: 'Test User' },
          setOnce: { firstSeen: '2024-01-01' },
          unset: ['oldProperty'],
        };

        await vemetric.trackEvent(eventName, {
          userIdentifier,
          userDisplayName,
          eventData,
          userData,
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith(
          `${mockHost}/e`,
          expect.objectContaining({
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Token: mockToken,
              'V-SDK': 'node',
              'V-SDK-Version': version,
            },
            signal: expect.any(AbortSignal),
          }),
        );

        const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
        const payload = JSON.parse(init.body as string);
        expect(payload).toEqual({
          name: eventName,
          userIdentifier,
          displayName: userDisplayName,
          customData: eventData,
          userData,
        });
      });

      it('should handle request errors gracefully', async () => {
        fetchSpy.mockRejectedValueOnce(new Error('Network error'));
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await vemetric.trackEvent('test_event', {
          userIdentifier: 'user123',
        });

        expect(consoleSpy).toHaveBeenCalledTimes(1);
        expect(consoleSpy).toHaveBeenNthCalledWith(1, 'Error tracking Vemetric event', expect.any(Error));
      });

      it('should drain response body and log error on non-2xx response', async () => {
        const response = new Response('{"error":"Unauthorized"}', {
          status: 401,
          statusText: 'Unauthorized',
        });
        fetchSpy.mockResolvedValueOnce(response);
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await vemetric.trackEvent('test_event', {
          userIdentifier: 'user123',
        });

        expect(response.bodyUsed).toBe(true);
        expect(consoleSpy).toHaveBeenCalledTimes(1);
        expect(consoleSpy).toHaveBeenNthCalledWith(1, 'Error tracking Vemetric event', {
          status: 401,
          statusText: 'Unauthorized',
        });
      });

      it('should cancel unexpectedly large response bodies instead of draining indefinitely', async () => {
        let chunksProduced = 0;
        let cancelled = false;
        const chunk = new Uint8Array(32 * 1024);

        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksProduced += 1;
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        });

        fetchSpy.mockResolvedValueOnce(new Response(stream, { status: 200 }));
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        await vemetric.trackEvent('test_event', {
          userIdentifier: 'user123',
        });

        expect(cancelled).toBe(true);
        expect(chunksProduced).toBeLessThanOrEqual(4);
        expect(consoleSpy).not.toHaveBeenCalled();
      });
    });

    describe('updateUser', () => {
      it('should send correct request with user data', async () => {
        const userIdentifier = 'user123';
        const userDisplayName = 'Jane Doe';
        const userAvatarUrl = 'https://example.com/avatar.png';
        const userData = {
          set: { name: 'Test User' },
          setOnce: { firstSeen: '2024-01-01' },
          unset: ['oldProperty'],
        };

        await vemetric.updateUser({
          userIdentifier,
          userDisplayName,
          userAvatarUrl,
          userData,
        });

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith(
          `${mockHost}/u`,
          expect.objectContaining({
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Token: mockToken,
              'V-SDK': 'node',
              'V-SDK-Version': version,
            },
            signal: expect.any(AbortSignal),
          }),
        );

        const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
        const payload = JSON.parse(init.body as string);
        expect(payload).toEqual({
          userIdentifier,
          displayName: userDisplayName,
          avatarUrl: userAvatarUrl,
          data: userData,
        });
      });
    });
  });

  describe('HTTP keep-alive and timeout regression tests', () => {
    let server: http.Server | null = null;
    let openSockets: Set<Socket>;

    async function startServer(handler: http.RequestListener) {
      openSockets = new Set();
      let totalConnections = 0;

      const httpServer = http.createServer(handler);
      httpServer.keepAliveTimeout = 60_000;

      httpServer.on('connection', (socket) => {
        totalConnections += 1;
        openSockets.add(socket);
        socket.on('close', () => {
          openSockets.delete(socket);
        });
      });

      await new Promise<void>((resolve) => {
        httpServer.listen(0, '127.0.0.1', () => resolve());
      });

      server = httpServer;
      const { port } = httpServer.address() as AddressInfo;

      return {
        host: `http://127.0.0.1:${port}`,
        getTotalConnections: () => totalConnections,
        getOpenSocketCount: () => openSockets.size,
      };
    }

    afterEach(async () => {
      vi.restoreAllMocks();
      if (server) {
        const closingServer = server;
        server = null;
        for (const socket of openSockets) {
          socket.destroy();
        }
        openSockets.clear();
        await new Promise<void>((resolve, reject) => {
          closingServer.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });

    it('should reuse keep-alive connections across sequential trackEvent calls', async () => {
      const receivedRequests: Array<{ url: string | undefined; headers: http.IncomingHttpHeaders; body: string }> = [];

      const { host, getTotalConnections, getOpenSocketCount } = await startServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          receivedRequests.push({ url: req.url, headers: req.headers, body });
          res.writeHead(200, {
            'Content-Type': 'application/json',
            Connection: 'keep-alive',
          });
          res.end(JSON.stringify({ ok: true, id: receivedRequests.length }));
        });
      });

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new Vemetric({ token: mockToken, host });

      const requestCount = 50;
      for (let i = 0; i < requestCount; i++) {
        await client.trackEvent('page_view', {
          userIdentifier: `user-${i}`,
          eventData: { index: i },
        });
      }

      expect(consoleSpy).not.toHaveBeenCalled();
      expect(receivedRequests).toHaveLength(requestCount);
      expect(receivedRequests[0]?.url).toBe('/e');
      expect(receivedRequests[0]?.headers.token).toBe(mockToken);
      expect(receivedRequests[0]?.headers['v-sdk']).toBe('node');
      expect(receivedRequests[0]?.headers['v-sdk-version']).toBe(version);
      expect(JSON.parse(receivedRequests[0]!.body)).toEqual({
        name: 'page_view',
        userIdentifier: 'user-0',
        customData: { index: 0 },
      });

      // Keep-alive pool reuses sockets across all 50 sequential requests (Node's Undici may open up to 2 pooled sockets).
      expect(getTotalConnections()).toBeLessThanOrEqual(2);
      expect(getOpenSocketCount()).toBeLessThanOrEqual(2);
    });

    it('should reuse keep-alive connections across concurrent batches', async () => {
      let handledCount = 0;

      const { host, getTotalConnections, getOpenSocketCount } = await startServer((req, res) => {
        req.resume();
        req.on('end', () => {
          handledCount += 1;
          res.writeHead(200, {
            'Content-Type': 'application/json',
            Connection: 'keep-alive',
          });
          res.end(JSON.stringify({ ok: true }));
        });
      });

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new Vemetric({ token: mockToken, host });

      const batchSize = 4;
      const batches = 10;

      for (let b = 0; b < batches; b++) {
        await Promise.all(
          Array.from({ length: batchSize }, (_, i) =>
            client.trackEvent('batch_event', { userIdentifier: `user-${b}-${i}` }),
          ),
        );
      }

      expect(consoleSpy).not.toHaveBeenCalled();
      expect(handledCount).toBe(batchSize * batches);
      // Connections stay bounded by concurrency rather than scaling with total requests (40).
      expect(getTotalConnections()).toBeLessThanOrEqual(batchSize * 2);
      expect(getOpenSocketCount()).toBeLessThanOrEqual(batchSize * 2);
    });

    it('should drain non-2xx responses cleanly and still reuse keep-alive connections', async () => {
      let handledCount = 0;

      const { host, getTotalConnections, getOpenSocketCount } = await startServer((req, res) => {
        req.resume();
        req.on('end', () => {
          handledCount += 1;
          res.writeHead(500, 'Internal Server Error', {
            'Content-Type': 'application/json',
            Connection: 'keep-alive',
          });
          res.end(JSON.stringify({ error: 'something went wrong', attempt: handledCount }));
        });
      });

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new Vemetric({ token: mockToken, host });

      const requestCount = 20;
      for (let i = 0; i < requestCount; i++) {
        await client.trackEvent('failing_event', { userIdentifier: `user-${i}` });
      }

      expect(handledCount).toBe(requestCount);
      expect(consoleSpy).toHaveBeenCalledTimes(requestCount);
      expect(consoleSpy).toHaveBeenCalledWith('Error tracking Vemetric event', {
        status: 500,
        statusText: 'Internal Server Error',
      });
      expect(getTotalConnections()).toBeLessThanOrEqual(2);
      expect(getOpenSocketCount()).toBeLessThanOrEqual(2);
    });

    it('should time out instead of hanging when response headers stall', async () => {
      const { host } = await startServer((req) => {
        // Intentionally never respond
        req.resume();
      });

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new Vemetric({ token: mockToken, host, timeout: 100 });

      const startedAt = Date.now();
      await client.trackEvent('stalled_headers', { userIdentifier: 'user-1' });
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(1_500);
      expect(consoleSpy).toHaveBeenCalledTimes(1);
      expect(consoleSpy).toHaveBeenCalledWith('Error tracking Vemetric event', expect.anything());
    });

    it('should time out instead of hanging when response body stalls after headers', async () => {
      const { host } = await startServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.flushHeaders();
          // Intentionally never finish the body
        });
      });

      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const client = new Vemetric({ token: mockToken, host, timeout: 100 });

      const startedAt = Date.now();
      await client.trackEvent('stalled_body', { userIdentifier: 'user-1' });
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(1_500);
      expect(consoleSpy).toHaveBeenCalledTimes(1);
      expect(consoleSpy).toHaveBeenCalledWith('Error tracking Vemetric event', expect.anything());
    });
  });
});
