import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LoginPage from './LoginPage';

describe('Login page — CSHSE member sign-in (Kennesaw 2026-12-02)', () => {
  it('POSITIVE: one-click member sign-in that returns to the requested page', () => {
    render(<MemoryRouter initialEntries={['/login?returnTo=%2Fself-study%2Fabc']}><LoginPage /></MemoryRouter>);
    const a = screen.getByTestId('login-memberclick');
    expect(a).toHaveTextContent('Sign in with your CSHSE member account');
    expect(a.getAttribute('href')).toBe('/sso/v1/memberclick/login?returnTo=%2Fself-study%2Fabc');
  });

  it('NEGATIVE: an off-site returnTo is ignored (dashboard instead)', () => {
    render(<MemoryRouter initialEntries={['/login?returnTo=https%3A%2F%2Fevil.example']}><LoginPage /></MemoryRouter>);
    expect(screen.getByTestId('login-memberclick').getAttribute('href')).toBe('/sso/v1/memberclick/login?returnTo=%2Fdashboard');
    render(<MemoryRouter initialEntries={['/login?returnTo=%2F%2Fevil.example']}><LoginPage /></MemoryRouter>);
    expect(screen.getAllByTestId('login-memberclick')[1].getAttribute('href')).toBe('/sso/v1/memberclick/login?returnTo=%2Fdashboard');
  });
});
