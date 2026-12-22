import {
  AuthApiError,
  createClient,
  type SupabaseClient,
} from '@supabase/supabase-js';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

import { AppError } from '../common/errors/app-error.js';
import { ErrorCode } from '../common/errors/error-codes.js';
import type { Environment } from '../config/env.js';
import { uploadedAvatarPath, resolveAvatarPath, isOwnAvatarPath } from '../modules/profiles/profiles.avatar.js';
import { AVATAR_BUCKET, AVATAR_SIGNED_URL_TTL_SECONDS, DEFAULT_AVATAR_PATH, ORPHAN_AVATAR_GRACE_PERIOD_MILLISECONDS, type ProfileRecord, type UpdateProfileInput } from '../modules/profiles/profiles.types.js';

const noSession = {
  auth: {
    autoRefreshToken: false,
    detectSessionInUrl: false,
    persistSession: false,
  },
};

const CredentialDenialCodes = new Set<string>([
  'invalid_credentials',
  'email_not_confirmed',
]);
const RecoveryIntentTtlMilliseconds = 60 * 60 * 1_000;

export interface ClaimsGateway {
  getClaims(accessToken: string): Promise<unknown>;
}

export interface PasswordCredentials {
  email: string;
  password: string;
}

export type SignUpCredentials = PasswordCredentials &
  ({ username: string } | { firstName: string; lastName: string });

export interface LoginTokens {
  accessToken: string;
  refreshToken: string;
}

export interface PasswordLoginGateway {
  signInWithPassword(
    credentials: PasswordCredentials,
  ): Promise<LoginTokens | null>;
}

export interface SignUpResult {
  user: { id: string; email: string };
  accessToken: string | null;
  refreshToken: string | null;
}

export interface RegisterGateway {
  signUp(credentials: SignUpCredentials): Promise<SignUpResult>;
}

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
  userId: string;
}

function sessionPurposeFromAccessToken(accessToken: string): string | undefined {
  const payload = accessToken.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    if (typeof claims !== 'object' || claims === null) return undefined;
    const purpose = (claims as Record<string, unknown>).session_purpose;
    return typeof purpose === 'string' ? purpose : undefined;
  } catch {
    return undefined;
  }
}

export interface RefreshGateway {
  refreshSession(refreshToken: string): Promise<RefreshedTokens>;
}

export interface PasswordResetRequestGateway {
  requestPasswordReset(email: string): Promise<void>;
}

export interface RecoveryIntentGateway {
  createRecoveryIntent(userId: string): Promise<void>;
}

export type OtpType = 'recovery' | 'register' | 'email_change';

export interface VerifyOtpResult {
  tokens: LoginTokens;
}

export interface OtpVerificationGateway {
  verifyOtp(email: string, code: string, type: OtpType): Promise<VerifyOtpResult | null>;
}

export interface PasswordUpdateGateway {
  updatePassword(accessToken: string, newPassword: string): Promise<void>;
}

export interface EmailChangeGateway {
  requestEmailChange(accessToken: string, email: string): Promise<void>;
}

export type SignOutScope = 'local' | 'global';

export interface SessionRevocationGateway {
  adminSignOut(accessToken: string, scope: SignOutScope): Promise<void>;
}

export interface UserRecord {
  id: string;
  email: string;
  status: 'ACTIVE' | 'DISABLED';
  createdAt: string;
}

export interface UserLookupGateway {
  getUserById(id: string): Promise<UserRecord | null>;
}

export interface UserEmailLookupGateway {
  findUserIdByEmail(email: string): Promise<string | null>;
}

export interface ProfileGateway {
  getProfileByUserId(accessToken: string, userId: string): Promise<ProfileRecord | null>;
  updateProfile(
    accessToken: string,
    userId: string,
    input: UpdateProfileInput,
  ): Promise<ProfileRecord | null>;
  cleanupOrphanedProfileAvatars(): Promise<number>;
}

export interface SupabaseResources
  extends ClaimsGateway,
    PasswordLoginGateway,
    RegisterGateway,
    RefreshGateway,
    SessionRevocationGateway,
    UserLookupGateway,
    UserEmailLookupGateway,
    ProfileGateway,
    PasswordResetRequestGateway,
    RecoveryIntentGateway,
    OtpVerificationGateway,
    PasswordUpdateGateway,
    EmailChangeGateway {
}

export function createSupabaseResources(config: Environment): SupabaseResources {
  const publicClient = createClient(
    config.SUPABASE_URL,
    config.SUPABASE_ANON_KEY,
    noSession,
  );
  const adminClient =
    config.SUPABASE_SERVICE_ROLE_KEY === undefined
      ? null
      : createClient(
          config.SUPABASE_URL,
          config.SUPABASE_SERVICE_ROLE_KEY,
          noSession,
        );

  // Avatar objects live in a private bucket on paths scoped to the verified user.
  function avatarStorage() {
    if (adminClient === null) {
      throw new AppError({
        code: ErrorCode.UPSTREAM_ERROR,
        statusCode: 503,
        message: 'Avatar storage unavailable',
      });
    }
    return adminClient.storage.from(AVATAR_BUCKET);
  }

  async function removeAvatarPathBestEffort(path: string): Promise<void> {
    try {
      await avatarStorage().remove([path]);
    } catch {
      // The scheduled orphan reconciliation job is the fallback.
    }
  }

  async function signAvatar(path: string): Promise<string> {
    const { data, error } = await avatarStorage().createSignedUrl(
      path,
      AVATAR_SIGNED_URL_TTL_SECONDS,
    );
    if (error !== null) throw error;
    return data.signedUrl;
  }

  // A profile read must not fail because its avatar cannot be signed (no
  // service role, missing object); the client shows a placeholder instead.
  async function profileAvatarUrl(
    userId: string,
    storedPath: string | null,
  ): Promise<string | null> {
    try {
      return await signAvatar(resolveAvatarPath(userId, storedPath));
    } catch {
      return null;
    }
  }

  function forAccessToken(accessToken: string) {
    return createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, {
      ...noSession,
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
  }

  async function verifiedSessionClaims(accessToken: string) {
    const { data, error } = await publicClient.auth.getClaims(accessToken);
    if (error !== null) throw error;
    return data?.claims ?? null;
  }

  async function resolveSessionClaims(accessToken: string) {
    const claims = await verifiedSessionClaims(accessToken);
    if (claims === null || claims.session_purpose !== undefined) return claims;
    if (adminClient && typeof claims.session_id === 'string') {
      const { data, error } = await adminClient.from('auth_session_purposes')
        .select('purpose').eq('session_id', claims.session_id).maybeSingle();
      if (error) throw error;
      if (data) return { ...claims, session_purpose: data.purpose };
    }
    if (claims.amr?.length && claims.amr.every(entry => typeof entry !== 'string' && entry.method === 'password')) {
      return { ...claims, session_purpose: 'standard' };
    }
    return claims;
  }

  return {
    async getProfileByUserId(accessToken, userId): Promise<ProfileRecord | null> {
      const { data, error } = await forAccessToken(accessToken)
        .from('profiles')
        .select('id,full_name,avatar_path')
        .eq('id', userId)
        .maybeSingle();
      if (error !== null) throw error;
      if (data === null) return null;
      return {
        displayName: String(data.full_name ?? ''),
        email: (await publicClient.auth.getUser(accessToken)).data.user?.email ?? null,
        avatarUrl: await profileAvatarUrl(
          data.id as string,
          data.avatar_path as string | null,
        ),
      };
    },
    async updateProfile(accessToken, userId, input): Promise<ProfileRecord | null> {
      const client = forAccessToken(accessToken);
      let newAvatarPath: string | undefined;
      let previousAvatarPath: string | null = null;
      if (input.avatar !== undefined) {
        const current = await client
          .from('profiles')
          .select('avatar_path')
          .eq('id', userId)
          .maybeSingle();
        if (current.error !== null) throw current.error;
        if (current.data === null) return null;
        previousAvatarPath = current.data.avatar_path as string | null;

        const storage = avatarStorage();
        newAvatarPath = uploadedAvatarPath(userId);
        let uploadError: Error | null;
        try {
          ({ error: uploadError } = await storage.upload(
            newAvatarPath,
            input.avatar.data,
            { contentType: input.avatar.contentType, upsert: false },
          ));
        } catch (cause) {
          await removeAvatarPathBestEffort(newAvatarPath);
          throw cause;
        }
        if (uploadError !== null) {
          // Storage may have accepted an upload even if its response was lost.
          // Best-effort compensation keeps such ambiguous failures bounded.
          await removeAvatarPathBestEffort(newAvatarPath);
          throw uploadError;
        }
      }
      const values = {
        ...(input.displayName === undefined ? {} : { full_name: input.displayName }),
        ...(newAvatarPath === undefined ? {} : { avatar_path: newAvatarPath }),
      };
      let data: {
        full_name: string | null;
        avatar_path: string | null;
      } | null;
      let error: Error | null;
      try {
        ({ data, error } = await client
          .from('profiles')
          .update(values)
          .eq('id', userId)
          .select('full_name,avatar_path')
          .maybeSingle());
      } catch (cause) {
        if (newAvatarPath !== undefined) await removeAvatarPathBestEffort(newAvatarPath);
        throw cause;
      }
      if (newAvatarPath !== undefined) {
        if (error !== null || data === null) {
          // The profile did not commit. Remove the just-uploaded object so the
          // client can retry with its in-session copy of the file.
          await removeAvatarPathBestEffort(newAvatarPath);
        } else if (
          previousAvatarPath !== null &&
          previousAvatarPath !== newAvatarPath &&
          isOwnAvatarPath(userId, previousAvatarPath)
        ) {
          // The profile already points at the new object. Failure to remove the
          // old one is harmless; the orphan reconciliation job will retry.
          await removeAvatarPathBestEffort(previousAvatarPath);
        }
      }
      if (error !== null) throw error;
      if (data === null) return null;
      return {
        displayName: data.full_name ?? '',
        email: (await publicClient.auth.getUser(accessToken)).data.user?.email ?? null,
        avatarUrl: await profileAvatarUrl(userId, data.avatar_path),
      };
    },
    async cleanupOrphanedProfileAvatars() {
      if (adminClient === null) return 0;
      const storage = adminClient.storage.from(AVATAR_BUCKET);
      const cutoff = Date.now() - ORPHAN_AVATAR_GRACE_PERIOD_MILLISECONDS;
      const profiles: Array<{ avatar_path: string | null }> = [];
      for (let offset = 0; ; offset += 1_000) {
        const { data, error } = await adminClient
          .from('profiles')
          .select('avatar_path')
          .range(offset, offset + 999);
        if (error !== null) throw error;
        const rows = data;
        profiles.push(...rows);
        if (rows.length < 1_000) break;
      }
      const referencedPaths = new Set(
        profiles
          .map((profile) => profile.avatar_path)
          .filter((path): path is string => path !== null),
      );

      const candidates = new Set<string>();
      const collectOrphans = async (folder: string, pathPrefix: string): Promise<void> => {
        for (let offset = 0; ; offset += 1_000) {
          const { data, error } = await storage.list(folder, {
            limit: 1_000,
            offset,
          });
          if (error !== null) throw error;
          const entries = data;
          for (const entry of entries) {
            const timestamp = entry.created_at ?? entry.updated_at;
            const path = typeof entry.name === 'string'
              ? `${pathPrefix}/${entry.name}`
              : null;
            if (
              path !== null &&
              entry.id !== null &&
              !referencedPaths.has(path) &&
              typeof timestamp === 'string' &&
              Date.parse(timestamp) < cutoff
            ) {
              candidates.add(path);
            }
          }
          if (entries.length < 1_000) break;
        }
      };

      const uploadsUsers: NonNullable<Awaited<ReturnType<typeof storage.list>>['data']> = [];
      for (let offset = 0; ; offset += 1_000) {
        const { data, error } = await storage.list('uploads', { limit: 1_000, offset });
        if (error !== null) throw error;
        const entries = data;
        uploadsUsers.push(...entries);
        if (entries.length < 1_000) break;
      }
      for (const entry of uploadsUsers) {
        if (
          typeof entry.name === 'string' &&
          /^[0-9a-f-]{36}$/i.test(entry.name) &&
          entry.id === null
        ) {
          await collectOrphans(`uploads/${entry.name}`, `uploads/${entry.name}`);
        }
      }

      // Sweep legacy saved-avatar paths too, so a failed best-effort deletion
      // during migration can still be recovered by this second layer.
      const rootEntries: NonNullable<Awaited<ReturnType<typeof storage.list>>['data']> = [];
      for (let offset = 0; ; offset += 1_000) {
        const { data, error } = await storage.list('', { limit: 1_000, offset });
        if (error !== null) throw error;
        const entries = data;
        rootEntries.push(...entries);
        if (entries.length < 1_000) break;
      }
      for (const entry of rootEntries) {
        if (
          typeof entry.name === 'string' &&
          /^[0-9a-f-]{36}$/i.test(entry.name) &&
          entry.id === null
        ) {
          await collectOrphans(entry.name, entry.name);
          await collectOrphans(`${entry.name}/avatars`, `${entry.name}/avatars`);
          await collectOrphans(`${entry.name}/pending`, `${entry.name}/pending`);
        }
      }

      if (candidates.size === 0) return 0;
      const paths = [...candidates];
      for (let offset = 0; offset < paths.length; offset += 1_000) {
        const { error: removeError } = await storage.remove(paths.slice(offset, offset + 1_000));
        if (removeError !== null) throw removeError;
      }
      return paths.length;
    },
    async getClaims(accessToken) {
      return resolveSessionClaims(accessToken);
    },
    async signInWithPassword(credentials) {
      const loginClient = createClient(
        config.SUPABASE_URL,
        config.SUPABASE_ANON_KEY,
        noSession,
      );
      const { data, error } = await loginClient.auth.signInWithPassword(
        credentials,
      );
      if (error !== null) {
        if (
          error.code !== undefined &&
          CredentialDenialCodes.has(error.code)
        ) {
          return null;
        }
        throw error;
      }
      return {
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
      };
    },
    async signUp(credentials) {
      const signUpClient = createClient(
        config.SUPABASE_URL,
        config.SUPABASE_ANON_KEY,
        noSession,
      );
      const displayName = 'username' in credentials
        ? credentials.username
        : `${credentials.firstName} ${credentials.lastName}`;
      const { data, error } = await signUpClient.auth.signUp({
        email: credentials.email,
        password: credentials.password,
        options: {
          data: {
            ...('username' in credentials ? {} : {
              first_name: credentials.firstName,
              last_name: credentials.lastName,
            }),
            display_name: displayName,
            full_name: displayName,
            username: displayName,
            fit_mirror_api_signup: true,
          },
        },
      });
      if (error !== null) throw error;
      if (data.user === null) {
        throw new Error('Supabase signUp did not return a user');
      }
      return {
        user: { id: data.user.id, email: data.user.email ?? credentials.email },
        accessToken: data.session?.access_token ?? null,
        refreshToken: data.session?.refresh_token ?? null,
      };
    },
    async refreshSession(refreshToken) {
      const refreshClient = createClient(
        config.SUPABASE_URL,
        config.SUPABASE_ANON_KEY,
        noSession,
      );
      const { data, error } = await refreshClient.auth.refreshSession({
        refresh_token: refreshToken,
      });
      if (error !== null) throw error;
      if (data.session === null) {
        throw new Error('Supabase refreshSession did not return a session');
      }
      if ((await resolveSessionClaims(data.session.access_token))?.session_purpose !== 'standard') {
        const error = new Error('Refresh is not allowed for this session purpose');
        Object.assign(error, { code: 'session_purpose_not_refreshable' });
        throw error;
      }
      return {
        accessToken: data.session.access_token,
        refreshToken: data.session.refresh_token,
        userId: data.session.user.id,
      };
    },
    async adminSignOut(accessToken, scope) {
      if (adminClient === null) {
        throw new AppError({
          code: ErrorCode.UPSTREAM_ERROR,
          statusCode: 503,
          message: 'Admin operations unavailable',
        });
      }
      const { error } = await adminClient.auth.admin.signOut(accessToken, scope);
      if (error !== null && error.code !== 'session_not_found') {
        throw error;
      }
    },
    async findUserIdByEmail(email) {
      if (adminClient === null) {
        throw new AppError({
          code: ErrorCode.UPSTREAM_ERROR,
          statusCode: 503,
          message: 'Admin operations unavailable',
        });
      }
      const normalized = email.toLowerCase();
      const perPage = 1000;
      for (let page = 1; ; page += 1) {
        const { data, error } = await adminClient.auth.admin.listUsers({
          page,
          perPage,
        });
        if (error !== null) throw error;
        const match = data.users.find(
          (user) => (user.email ?? '').toLowerCase() === normalized,
        );
        if (match !== undefined) return match.id;
        if (data.users.length < perPage) return null;
      }
    },
    async requestPasswordReset(email) {
      const { error } = await publicClient.auth.resetPasswordForEmail(email);
      if (error !== null) throw error;
    },
    async createRecoveryIntent(userId) {
      if (adminClient === null) {
        throw new AppError({
          code: ErrorCode.UPSTREAM_ERROR,
          statusCode: 503,
          message: 'Admin operations unavailable',
        });
      }
      const { error } = await adminClient.from('auth_recovery_intents').upsert(
        {
          user_id: userId,
          expires_at: new Date(Date.now() + RecoveryIntentTtlMilliseconds).toISOString(),
        },
        { onConflict: 'user_id' },
      );
      if (error !== null) throw error;
    },
    async requestEmailChange(accessToken, email) {
      const response = await fetch(
        new URL('/auth/v1/user', config.SUPABASE_URL).toString(),
        {
          method: 'PUT',
          headers: {
            apikey: config.SUPABASE_ANON_KEY,
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ email }),
        },
      );
      if (!response.ok) {
        let body: { code?: unknown; error_code?: unknown; message?: unknown; msg?: unknown } = {};
        try {
          body = (await response.json()) as typeof body;
        } catch {
          // Proxies can return an empty or non-JSON error response.
        }
        const error = new Error(
          typeof body.msg === 'string'
            ? body.msg
            : typeof body.message === 'string'
              ? body.message
              : response.statusText,
        );
        Object.assign(error, {
          code: typeof body.code === 'string'
            ? body.code
            : typeof body.error_code === 'string'
              ? body.error_code
              : undefined,
          status: response.status,
        });
        throw error;
      }
    },
    async verifyOtp(email, code, type) {
      // Supabase's own OTP type enum has no 'register' — 'signup' is its
      // equivalent for a new-account confirmation code. 'recovery' and
      // 'email_change' already match Supabase's names.
      const supabaseType = type === 'register' ? 'signup' : type;
      const otpClient = createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY, noSession);
      const { data, error } = await otpClient.auth.verifyOtp({
        email,
        token: code,
        type: supabaseType,
      });
      if (error !== null) {
        if (error.code === 'otp_expired') return null;
        throw error;
      }
      if (data.session === null) {
        throw new Error('Supabase verifyOtp did not return a session');
      }
      if (adminClient && sessionPurposeFromAccessToken(data.session.access_token) === undefined) {
        const claims = await verifiedSessionClaims(data.session.access_token);
        if (typeof claims?.session_id === 'string' && type !== 'email_change') {
          const { error: sessionError } = await adminClient.from('auth_session_purposes').upsert({
            session_id: claims.session_id,
            purpose: type === 'register' ? 'standard' : 'recovery',
          });
          if (sessionError) throw sessionError;
        }
      }
      return {
        tokens: {
          accessToken: data.session.access_token,
          refreshToken: data.session.refresh_token,
        },
      };
    },
    async updatePassword(accessToken, newPassword) {
      const response = await fetch(
        new URL('/auth/v1/user', config.SUPABASE_URL).toString(),
        {
          method: 'PUT',
          headers: {
            apikey: config.SUPABASE_ANON_KEY,
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ password: newPassword }),
        },
      );
      if (!response.ok) {
        let body: {
          code?: unknown;
          error?: unknown;
          error_code?: unknown;
          error_description?: unknown;
          message?: unknown;
          msg?: unknown;
        } = {};
        try {
          body = (await response.json()) as typeof body;
        } catch {
          // Proxies can return an empty or non-JSON error response.
        }
        const code =
          typeof body.code === 'string'
            ? body.code
            : typeof body.error_code === 'string'
              ? body.error_code
              : undefined;
        const message =
          typeof body.msg === 'string'
            ? body.msg
            : typeof body.message === 'string'
              ? body.message
              : typeof body.error_description === 'string'
                ? body.error_description
                : typeof body.error === 'string'
                  ? body.error
                  : response.statusText || 'Supabase password update failed';
        throw new AuthApiError(message, response.status, code);
      }
    },
    async getUserById(id) {
      if (adminClient === null) {
        throw new AppError({
          code: ErrorCode.UPSTREAM_ERROR,
          statusCode: 503,
          message: 'Admin operations unavailable',
        });
      }
      const { data, error } = await adminClient.auth.admin.getUserById(id);
      if (error !== null) {
        if (error.code === 'user_not_found') return null;
        throw error;
      }
      return {
        id: data.user.id,
        email: data.user.email ?? '',
        status: data.user.banned_until === undefined ? 'ACTIVE' : 'DISABLED',
        createdAt: data.user.created_at,
      };
    },
  };
}

export interface SupabasePluginOptions {
  resources?: SupabaseResources;
}

const supabasePlugin: FastifyPluginAsync<SupabasePluginOptions> = (
  fastify,
  options,
) => {
  fastify.decorate(
    'supabase',
    options.resources ?? createSupabaseResources(fastify.config),
  );
  return Promise.resolve();
};

export default fp(supabasePlugin, {
  fastify: '5.x',
  name: 'app-supabase',
});
