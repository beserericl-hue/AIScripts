import { useState } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { useAuthStore } from '../store/authStore';

export default function LoginPage() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [params] = useSearchParams();
  const justReset = params.get('reset') === '1';
  const linkError = params.get('linkError') === '1';
  const rawReturn = params.get('returnTo') || '/dashboard';
  const returnTo = rawReturn.startsWith('/') && !rawReturn.startsWith('//') ? rawReturn : '/dashboard';
  const navigate = useNavigate();
  const login = useAuthStore((state) => state.login);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsLoading(true);

    try {
      await login(email, password);
      navigate(returnTo);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Login failed. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
      <div className="card max-w-md w-full">
        <div className="p-8">
          {/* Logo and Title */}
          <div className="text-center mb-8">
            <img
              src="/cshse-logo.svg"
              alt="CSHSE"
              className="mx-auto h-24 w-24"
            />
            <h1 className="mt-4 text-2xl font-bold text-gray-900">
              Self-Study Portal
            </h1>
            <p className="mt-1 text-sm text-gray-500">
              Sign in to your account
            </p>
          </div>

          {/* CSHSE members (program coordinators, readers) sign in with their
              CSHSE member account — no separate password. Kennesaw 2026-12-02:
              going through the member-site menu every time was cumbersome; this
              page can be bookmarked and is one click (MemberClicks sends a
              signed-in member straight back here). */}
          <a
            href={`/sso/v1/memberclick/login?returnTo=${encodeURIComponent(returnTo)}`}
            data-testid="login-memberclick"
            className="btn btn-primary w-full"
          >
            Sign in with your CSHSE member account
          </a>
          <p className="mt-2 text-center text-xs text-gray-500">
            Tip: bookmark this page — it takes you straight to your self-study.
          </p>
          <div className="my-6 flex items-center gap-3 text-xs text-gray-400">
            <span className="h-px flex-1 bg-gray-200" />
            or sign in with email
            <span className="h-px flex-1 bg-gray-200" />
          </div>

          {/* Login Form */}
          <form className="space-y-5" onSubmit={handleSubmit}>
            {justReset && (
              <div className="alert alert-success" data-testid="login-reset-done">
                Your password has been reset. Please sign in with your new password.
              </div>
            )}
            {linkError && (
              <div className="alert alert-error" data-testid="login-link-error">
                That sign-in link is invalid or has expired. Please request a new one.
              </div>
            )}
            {error && (
              <div className="alert alert-error">
                {error}
              </div>
            )}

            <div className="form-group">
              <label htmlFor="email" className="form-label">
                Email address
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="form-input"
                placeholder="you@example.com"
              />
            </div>

            <div className="form-group">
              <label htmlFor="password" className="form-label">
                Password
              </label>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="form-input"
                placeholder="Enter your password"
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="btn btn-secondary w-full"
            >
              {isLoading ? (
                <>
                  <span className="spinner w-4 h-4 mr-2"></span>
                  Signing in...
                </>
              ) : (
                'Sign in'
              )}
            </button>

            <div className="flex flex-col items-center gap-1.5">
              <Link
                to="/sign-in-link"
                data-testid="sign-in-link-link"
                className="text-sm font-semibold text-primary-700 hover:text-primary-800 hover:underline"
              >
                Email me a sign-in link (no password)
              </Link>
              <Link
                to="/forgot-password"
                data-testid="forgot-password-link"
                className="text-xs font-medium text-gray-500 hover:text-gray-700 hover:underline"
              >
                Forgot password?
              </Link>
            </div>
          </form>

          {/* Footer */}
          <p className="mt-6 text-center text-xs text-gray-400">
            Council for Standards in Human Service Education
          </p>
        </div>
      </div>
    </div>
  );
}
