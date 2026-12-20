import Type from 'typebox';
import Schema from 'typebox/schema';

import {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_RATE_LIMIT_MAX,
  DEFAULT_RATE_LIMIT_WINDOW,
  DEFAULT_AUTH_LOGIN_RATE_LIMIT_MAX,
  DEFAULT_AUTH_LOGIN_RATE_LIMIT_WINDOW,
  DEFAULT_AUTH_REGISTER_RATE_LIMIT_MAX,
  DEFAULT_AUTH_REGISTER_RATE_LIMIT_WINDOW,
  DEFAULT_AUTH_REFRESH_RATE_LIMIT_MAX,
  DEFAULT_AUTH_REFRESH_RATE_LIMIT_WINDOW,
  DEFAULT_AUTH_FORGOT_PASSWORD_RATE_LIMIT_MAX,
  DEFAULT_AUTH_FORGOT_PASSWORD_RATE_LIMIT_WINDOW,
  DEFAULT_AUTH_VERIFY_OTP_RATE_LIMIT_MAX,
  DEFAULT_AUTH_VERIFY_OTP_RATE_LIMIT_WINDOW,
  DEFAULT_AUTH_CHANGE_EMAIL_RATE_LIMIT_MAX,
  DEFAULT_AUTH_CHANGE_EMAIL_RATE_LIMIT_WINDOW,
} from './constants.js';

const HttpUrl = Type.String({ pattern: '^https?://[^\\s]+$' });

const EnvironmentSchema = Type.Object(
  {
    NODE_ENV: Type.Union([
      Type.Literal('development'),
      Type.Literal('test'),
      Type.Literal('production'),
    ]),
    PORT: Type.Integer({ minimum: 1, maximum: 65_535 }),
    HOST: Type.String({ minLength: 1 }),
    LOG_LEVEL: Type.Union([
      Type.Literal('fatal'),
      Type.Literal('error'),
      Type.Literal('warn'),
      Type.Literal('info'),
      Type.Literal('debug'),
      Type.Literal('trace'),
      Type.Literal('silent'),
    ]),
    LOG_PRETTY: Type.Boolean(),
    BODY_LIMIT_BYTES: Type.Integer({ minimum: 1 }),
    RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    AUTH_LOGIN_RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    AUTH_LOGIN_RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    AUTH_REGISTER_RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    AUTH_REGISTER_RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    AUTH_REFRESH_RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    AUTH_REFRESH_RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    AUTH_FORGOT_PASSWORD_RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    AUTH_FORGOT_PASSWORD_RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    AUTH_VERIFY_OTP_RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    AUTH_VERIFY_OTP_RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    AUTH_CHANGE_EMAIL_RATE_LIMIT_MAX: Type.Integer({ minimum: 1 }),
    AUTH_CHANGE_EMAIL_RATE_LIMIT_WINDOW: Type.String({ minLength: 1 }),
    DOCS_ENABLED: Type.Boolean(),
    SUPABASE_URL: HttpUrl,
    SUPABASE_ANON_KEY: Type.String({ minLength: 1 }),
    SUPABASE_SERVICE_ROLE_KEY: Type.Optional(Type.String({ minLength: 1 })),
    RESEND_API_KEY: Type.Optional(Type.String({ minLength: 1 })),
    SUPABASE_JWT_ISSUER: HttpUrl,
    SUPABASE_JWT_AUDIENCE: Type.String({ minLength: 1 }),
    CORS_ORIGINS: Type.Array(HttpUrl),
  },
  { additionalProperties: false },
);

const EnvironmentValidator = Schema.Compile(EnvironmentSchema);

const RateLimitWindowPattern =
  /^((?:\d+(?:\.\d+)?|\.\d+)) *(?:(m(?:illiseconds?|s(?:ecs?)?))|(s(?:ec(?:onds?|s)?)?)|(m(?:in(?:utes?|s)?)?)|(h(?:ours?|rs?)?)|(d(?:ays?)?)|(w(?:eeks?|ks?)?)|(y(?:ears?|rs?)?))?$/i;

type ParsedEnvironment = Type.Static<typeof EnvironmentSchema>;
export type Environment = Readonly<
  Omit<ParsedEnvironment, 'CORS_ORIGINS'> & {
    CORS_ORIGINS: readonly string[];
  }
>;
export type RawEnvironment = NodeJS.ProcessEnv | Record<string, string | undefined>;

function parseInteger(value: string | undefined, fallback: number): number {
  return value === undefined || value === '' ? fallback : Number(value);
}

function parseOptionalBoolean(
  value: string | undefined,
  fallback: boolean,
): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return value as unknown as boolean;
}

function optionalValue(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized === '' ? undefined : normalized;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function isValidRateLimitWindow(value: string): boolean {
  const match = RateLimitWindowPattern.exec(value);
  if (match?.[1] === undefined) return false;

  const amount = Number(match[1]);
  const multiplier =
    match[2] !== undefined
      ? 1
      : match[3] !== undefined
        ? 1_000
        : match[4] !== undefined
          ? 60_000
          : match[5] !== undefined
            ? 3_600_000
            : match[6] !== undefined
              ? 86_400_000
              : match[7] !== undefined
                ? 604_800_000
                : match[8] !== undefined
                  ? 31_557_600_000
                  : 1;
  const milliseconds = amount * multiplier;
  return Number.isFinite(milliseconds) && milliseconds > 0;
}

export class EnvironmentConfigurationError extends Error {
  constructor(fields: Iterable<string>) {
    const names = [...new Set(fields)].filter(Boolean).join(', ');
    super(names
      ? `Missing or invalid environment variables: ${names}`
      : 'Invalid environment configuration.');
  }
}

export function parseEnv(input: RawEnvironment): Environment {
  const nodeEnv = input.NODE_ENV ?? 'development';
  const supabaseUrl = optionalValue(input.SUPABASE_URL);
  const serviceRoleKey = optionalValue(input.SUPABASE_SERVICE_ROLE_KEY);
  const resendApiKey = optionalValue(input.RESEND_API_KEY);

  const candidate = {
    NODE_ENV: nodeEnv,
    PORT: parseInteger(input.PORT, 3000),
    HOST: input.HOST ?? '0.0.0.0',
    LOG_LEVEL: input.LOG_LEVEL ?? 'info',
    LOG_PRETTY: parseOptionalBoolean(input.LOG_PRETTY, nodeEnv === 'development'),
    BODY_LIMIT_BYTES: parseInteger(
      input.BODY_LIMIT_BYTES,
      DEFAULT_BODY_LIMIT_BYTES,
    ),
    RATE_LIMIT_MAX: parseInteger(input.RATE_LIMIT_MAX, DEFAULT_RATE_LIMIT_MAX),
    RATE_LIMIT_WINDOW: input.RATE_LIMIT_WINDOW ?? DEFAULT_RATE_LIMIT_WINDOW,
    AUTH_LOGIN_RATE_LIMIT_MAX: parseInteger(
      input.AUTH_LOGIN_RATE_LIMIT_MAX,
      DEFAULT_AUTH_LOGIN_RATE_LIMIT_MAX,
    ),
    AUTH_LOGIN_RATE_LIMIT_WINDOW:
      input.AUTH_LOGIN_RATE_LIMIT_WINDOW ?? DEFAULT_AUTH_LOGIN_RATE_LIMIT_WINDOW,
    AUTH_REGISTER_RATE_LIMIT_MAX: parseInteger(
      input.AUTH_REGISTER_RATE_LIMIT_MAX,
      DEFAULT_AUTH_REGISTER_RATE_LIMIT_MAX,
    ),
    AUTH_REGISTER_RATE_LIMIT_WINDOW:
      input.AUTH_REGISTER_RATE_LIMIT_WINDOW ??
      DEFAULT_AUTH_REGISTER_RATE_LIMIT_WINDOW,
    AUTH_REFRESH_RATE_LIMIT_MAX: parseInteger(
      input.AUTH_REFRESH_RATE_LIMIT_MAX,
      DEFAULT_AUTH_REFRESH_RATE_LIMIT_MAX,
    ),
    AUTH_REFRESH_RATE_LIMIT_WINDOW:
      input.AUTH_REFRESH_RATE_LIMIT_WINDOW ??
      DEFAULT_AUTH_REFRESH_RATE_LIMIT_WINDOW,
    AUTH_FORGOT_PASSWORD_RATE_LIMIT_MAX: parseInteger(
      input.AUTH_FORGOT_PASSWORD_RATE_LIMIT_MAX,
      DEFAULT_AUTH_FORGOT_PASSWORD_RATE_LIMIT_MAX,
    ),
    AUTH_FORGOT_PASSWORD_RATE_LIMIT_WINDOW:
      input.AUTH_FORGOT_PASSWORD_RATE_LIMIT_WINDOW ??
      DEFAULT_AUTH_FORGOT_PASSWORD_RATE_LIMIT_WINDOW,
    AUTH_VERIFY_OTP_RATE_LIMIT_MAX: parseInteger(
      input.AUTH_VERIFY_OTP_RATE_LIMIT_MAX,
      DEFAULT_AUTH_VERIFY_OTP_RATE_LIMIT_MAX,
    ),
    AUTH_VERIFY_OTP_RATE_LIMIT_WINDOW:
      input.AUTH_VERIFY_OTP_RATE_LIMIT_WINDOW ??
      DEFAULT_AUTH_VERIFY_OTP_RATE_LIMIT_WINDOW,
    AUTH_CHANGE_EMAIL_RATE_LIMIT_MAX: parseInteger(
      input.AUTH_CHANGE_EMAIL_RATE_LIMIT_MAX,
      DEFAULT_AUTH_CHANGE_EMAIL_RATE_LIMIT_MAX,
    ),
    AUTH_CHANGE_EMAIL_RATE_LIMIT_WINDOW:
      input.AUTH_CHANGE_EMAIL_RATE_LIMIT_WINDOW ??
      DEFAULT_AUTH_CHANGE_EMAIL_RATE_LIMIT_WINDOW,
    DOCS_ENABLED: parseOptionalBoolean(
      input.DOCS_ENABLED,
      nodeEnv !== 'production',
    ),
    SUPABASE_URL: supabaseUrl,
    SUPABASE_ANON_KEY: optionalValue(input.SUPABASE_ANON_KEY),
    SUPABASE_JWT_ISSUER: optionalValue(input.SUPABASE_JWT_ISSUER) ??
      (supabaseUrl === undefined ? undefined : `${supabaseUrl.replace(/\/$/, '')}/auth/v1`),
    SUPABASE_JWT_AUDIENCE: input.SUPABASE_JWT_AUDIENCE ?? 'authenticated',
    CORS_ORIGINS: (input.CORS_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    ...(serviceRoleKey === undefined
      ? {}
      : { SUPABASE_SERVICE_ROLE_KEY: serviceRoleKey }),
    ...(resendApiKey === undefined
      ? {}
      : { RESEND_API_KEY: resendApiKey }),
  };

  if (!EnvironmentValidator.Check(candidate)) {
    const [, errors] = EnvironmentValidator.Errors(candidate);
    throw new EnvironmentConfigurationError(
      errors.map((error) => error.instancePath.split('/')[1] ?? '')
        .filter((field) => Object.hasOwn(candidate, field))
        .filter((field) => field !== 'SUPABASE_JWT_ISSUER' || supabaseUrl !== undefined),
    );
  }

  const invalidFields: string[] = [];
  for (const field of ['SUPABASE_URL', 'SUPABASE_JWT_ISSUER'] as const) {
    if (!isHttpUrl(candidate[field])) invalidFields.push(field);
  }
  if (candidate.CORS_ORIGINS.some((origin) => !isHttpUrl(origin))) {
    invalidFields.push('CORS_ORIGINS');
  }
  for (const field of [
    'RATE_LIMIT_WINDOW',
    'AUTH_LOGIN_RATE_LIMIT_WINDOW',
    'AUTH_REGISTER_RATE_LIMIT_WINDOW',
    'AUTH_REFRESH_RATE_LIMIT_WINDOW',
    'AUTH_FORGOT_PASSWORD_RATE_LIMIT_WINDOW',
    'AUTH_VERIFY_OTP_RATE_LIMIT_WINDOW',
    'AUTH_CHANGE_EMAIL_RATE_LIMIT_WINDOW',
  ] as const) {
    if (!isValidRateLimitWindow(candidate[field])) invalidFields.push(field);
  }
  if (invalidFields.length > 0) throw new EnvironmentConfigurationError(invalidFields);
  return Object.freeze({
    ...candidate,
    CORS_ORIGINS: Object.freeze([...candidate.CORS_ORIGINS]),
  });
}
