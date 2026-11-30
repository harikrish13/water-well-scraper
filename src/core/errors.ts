/** Bad user input (unknown state/county, bad flag). CLI exit code 3. */
export class InputError extends Error {
  name = 'InputError';
  constructor(message: string, public suggestions: string[] = []) {
    super(message);
  }
}

/** The source showed a CAPTCHA / bot wall. We stop instead of trying to get past it. */
export class AdapterBlockedError extends Error {
  name = 'AdapterBlockedError';
}

/** The source rejected a credential (401/403 on an authenticated call). */
export class CredentialRejectedError extends Error {
  name = 'CredentialRejectedError';
  constructor(public key: string) {
    super(`credential for ${key} was rejected by the source`);
  }
}

export class HttpError extends Error {
  name = 'HttpError';
  constructor(public status: number, public url: string, public bodySnippet = '') {
    super(`HTTP ${status} for ${url}`);
  }
}

export class CancelledError extends Error {
  name = 'CancelledError';
  constructor() {
    super('cancelled');
  }
}
