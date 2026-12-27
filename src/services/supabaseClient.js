import { createClient } from '@supabase/supabase-js';

/**
 * Frontend-safe Supabase configuration.
 *
 * Only the publishable/anon key belongs in the browser. Never place a
 * service-role key in Vite environment variables (they are bundled into the
 * client). When configuration is missing, the local diary continues to work
 * completely offline and cloud screens explain the required setup.
 */
export function getSupabaseConfig() {
  const env = import.meta.env || {};
  const url = String(env.VITE_SUPABASE_URL || '').trim();
  const anonKey = String(
    env.VITE_SUPABASE_ANON_KEY ||
      env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      ''
  ).trim();
  return {
    url,
    anonKey,
    configured: Boolean(url && anonKey),
  };
}

export function isSupabaseConfigured() {
  return getSupabaseConfig().configured;
}

let clientInstance = null;

export function getSupabaseClient() {
  if (!isSupabaseConfigured()) return null;
  if (!clientInstance) {
    const { url, anonKey } = getSupabaseConfig();
    clientInstance = createClient(url, anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
      },
      global: {
        headers: {
          'x-application-name': 'the-quiet-pages',
        },
      },
    });
  }
  return clientInstance;
}

export function resetSupabaseClientForTests() {
  clientInstance = null;
}

export function getOAuthRedirectUrl() {
  if (typeof window === 'undefined') return undefined;
  return `${window.location.origin}${window.location.pathname}`;
}

export async function signInWithGoogle() {
  const supabase = getSupabaseClient();
  if (!supabase) {
    return {
      ok: false,
      error: 'Cloud authentication is not configured on this build.',
    };
  }
  try {
    const { error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: getOAuthRedirectUrl(),
        queryParams: { prompt: 'select_account' },
      },
    });
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'Unable to start Google sign-in. Check your connection.',
    };
  }
}

export async function signOutCloudAccount() {
  const supabase = getSupabaseClient();
  if (!supabase) return { ok: true };
  try {
    const { error } = await supabase.auth.signOut();
    if (error) return { ok: false, error: error.message };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Unable to sign out right now.' };
  }
}

export async function getCloudSession() {
  const supabase = getSupabaseClient();
  if (!supabase) return null;
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) return null;
    return data?.session || null;
  } catch {
    return null;
  }
}

export function onCloudAuthStateChange(callback) {
  const supabase = getSupabaseClient();
  if (!supabase) return () => {};
  const { data } = supabase.auth.onAuthStateChange((event, session) => {
    callback({ event, session });
  });
  return () => {
    try {
      data?.subscription?.unsubscribe();
    } catch {
      // no-op
    }
  };
}

export function sessionToAccount(session) {
  const user = session?.user;
  if (!user) return null;
  return {
    userId: user.id,
    email: user.email || '',
    displayName:
      user.user_metadata?.full_name ||
      user.user_metadata?.name ||
      user.email ||
      'Google account',
    avatarUrl: user.user_metadata?.avatar_url || null,
    provider: user.app_metadata?.provider || 'google',
    expiresAt: session?.expires_at || null,
  };
}
