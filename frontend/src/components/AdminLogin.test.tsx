import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminLogin } from './AdminLogin';

const renderLogin = (overrides: Partial<{ error: string | null; onAuthenticated: () => void }> = {}) => {
  const props = { error: null, onAuthenticated: vi.fn(), ...overrides };
  return { ...render(<AdminLogin {...props} />), onAuthenticated: props.onAuthenticated };
};

beforeEach(() => {
  sessionStorage.clear();
});

describe('AdminLogin', () => {
  it('explains a rejected token instead of silently re-showing the form', () => {
    renderLogin({ error: 'Token expired' });

    expect(screen.getByText('Token expired')).toBeInTheDocument();
  });

  it('keeps the unlock button disabled until a non-blank token is entered', async () => {
    const user = userEvent.setup();
    renderLogin();

    const button = screen.getByRole('button', { name: /Unlock console/ });
    expect(button).toBeDisabled();

    await user.type(screen.getByLabelText('Admin token'), '   ');
    expect(button).toBeDisabled();

    await user.type(screen.getByLabelText('Admin token'), 'kg-admin_abc');
    expect(button).toBeEnabled();
  });

  it('stores the trimmed token and hands control back to the console', async () => {
    const user = userEvent.setup();
    const { onAuthenticated } = renderLogin();

    await user.type(screen.getByLabelText('Admin token'), '  kg-admin_abc  ');
    await user.click(screen.getByRole('button', { name: /Unlock console/ }));

    // Whitespace from a copy/paste must not become part of the bearer token.
    expect(sessionStorage.getItem('keygate.admin_token')).toBe('kg-admin_abc');
    expect(onAuthenticated).toHaveBeenCalledTimes(1);
  });
});
