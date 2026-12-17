import pkg from '../package.json' with { type: 'json' };

export type Options = {
  token: string;
  host?: string;
  timeout?: number;
};

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_DRAIN_BYTES = 64 * 1024;

const DEFAULT_OPTIONS: Required<Options> = {
  token: '',
  host: 'https://hub.vemetric.com',
  timeout: DEFAULT_TIMEOUT_MS,
};

function getBasicRequestHeaders(token: string) {
  return {
    Token: token,
    'V-SDK': 'node',
    'V-SDK-Version': pkg.version,
  };
}

async function drainResponseBody(response: Response): Promise<void> {
  const body = response.body;
  if (!body || response.bodyUsed) {
    return;
  }

  const reader = body.getReader();
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      totalBytes += value?.byteLength ?? 0;
      if (totalBytes > MAX_DRAIN_BYTES) {
        await reader.cancel();
        break;
      }
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors after a read failure
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

type UserDataProps = {
  set?: object;
  setOnce?: object;
  unset?: Array<string>;
};

type EventProps = {
  userIdentifier: string;
  userDisplayName?: string;
  eventData?: Record<string, unknown>;
  userData?: UserDataProps;
};

type UserUpdateProps = {
  userIdentifier: string;
  userDisplayName?: string;
  userAvatarUrl?: string;
  userData?: UserDataProps;
};

export class Vemetric {
  private options: Required<Options> = DEFAULT_OPTIONS;

  constructor(options: Options) {
    if (!options.token || options.token.length < 3) {
      throw new Error('Please provide your Public Token.');
    }

    if (options.timeout !== undefined && (!Number.isFinite(options.timeout) || options.timeout <= 0)) {
      throw new Error('Timeout must be a positive number.');
    }

    this.options = {
      token: options.token,
      host: options.host ?? DEFAULT_OPTIONS.host,
      timeout: options.timeout ?? DEFAULT_OPTIONS.timeout,
    };
  }

  private async sendRequest(
    path: string,
    payload?: Record<string, unknown>,
    headers?: Record<string, string | undefined>,
  ): Promise<void> {
    const data = payload ? JSON.stringify(payload) : undefined;
    const requestHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined) {
          requestHeaders[key] = value;
        }
      }
    }

    const response = await fetch(`${this.options.host}${path}`, {
      method: 'POST',
      headers: requestHeaders,
      body: data,
      signal: AbortSignal.timeout(this.options.timeout),
    });

    let drainError: unknown;
    try {
      await drainResponseBody(response);
    } catch (error) {
      drainError = error;
    }

    if (!response.ok) {
      throw {
        status: response.status,
        statusText: response.statusText,
      };
    }

    if (drainError !== undefined) {
      throw drainError;
    }
  }

  async trackEvent(eventName: string, { eventData, userIdentifier, userDisplayName, userData }: EventProps) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const payload: any = {
        name: eventName,
        userIdentifier,
      };
      if (eventData) {
        payload.customData = eventData;
      }
      if (userDisplayName) {
        payload.displayName = userDisplayName;
      }
      if (userData) {
        payload.userData = userData;
      }

      const headers = getBasicRequestHeaders(this.options.token);
      await this.sendRequest('/e', payload, headers);
    } catch (error) {
      console.error('Error tracking Vemetric event', error);
    }
  }

  async updateUser({ userIdentifier, userDisplayName, userAvatarUrl, userData }: UserUpdateProps) {
    try {
      const payload = {
        userIdentifier,
        displayName: userDisplayName,
        avatarUrl: userAvatarUrl,
        data: userData,
      };

      const headers = getBasicRequestHeaders(this.options.token);
      await this.sendRequest('/u', payload, headers);
    } catch (error) {
      console.error('Error updating Vemetric user', error);
    }
  }
}
