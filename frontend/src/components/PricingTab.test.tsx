import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelPricing, Provider } from '../types';
import { PricingTab } from './PricingTab';
import { deletePricing, fetchPricing, savePricing } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, fetchPricing: vi.fn(), savePricing: vi.fn(), deletePricing: vi.fn() };
});

const mockFetchPricing = vi.mocked(fetchPricing);
const mockSavePricing = vi.mocked(savePricing);
const mockDeletePricing = vi.mocked(deletePricing);

const providers = [{ id: 'p1', name: 'OpenAI', preset: 'openai', spec_yaml: '', is_active: 1 }] as Provider[];

const rows: ModelPricing[] = [
  { id: 'pr1', provider_id: 'p1', model: 'gpt-4o', input_per_mtok: 2.5, output_per_mtok: 10 },
  { id: 'pr2', provider_id: '*', model: '*', input_per_mtok: 0.15, output_per_mtok: 0.6 },
];

const renderPricing = (onRefresh = vi.fn()) =>
  render(<PricingTab providers={providers} onRefresh={onRefresh} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchPricing.mockResolvedValue(rows);
  mockSavePricing.mockResolvedValue({ success: true, id: 'pr3' });
  mockDeletePricing.mockResolvedValue(true);
});

describe('PricingTab', () => {
  it('renders the configured prices with four-decimal rates and a row count', async () => {
    renderPricing();

    expect(await screen.findByText('gpt-4o')).toBeInTheDocument();
    expect(screen.getByText('2.5000')).toBeInTheDocument();
    expect(screen.getByText('10.0000')).toBeInTheDocument();
    expect(screen.getByText('0.1500')).toBeInTheDocument();
    expect(screen.getByText('0.6000')).toBeInTheDocument();
    expect(screen.getByText('2 rows')).toBeInTheDocument();
  });

  it('explains that requests are unmetered when no pricing rows exist', async () => {
    mockFetchPricing.mockResolvedValueOnce([]);
    renderPricing();

    expect(await screen.findByText(/No pricing rows yet/)).toBeInTheDocument();
    expect(screen.getByText('0 rows')).toBeInTheDocument();
  });

  it('requires a provider and model before saving', async () => {
    const user = userEvent.setup();
    renderPricing();
    await screen.findByText('gpt-4o');

    await user.click(screen.getByRole('button', { name: 'Save Pricing' }));

    expect(screen.getByRole('status')).toHaveTextContent('Provider and model are required');
    expect(mockSavePricing).not.toHaveBeenCalled();
  });

  it('rejects non-numeric or negative prices', async () => {
    const user = userEvent.setup();
    renderPricing();
    await screen.findByText('gpt-4o');

    await user.selectOptions(screen.getByLabelText('Provider:'), 'p1');
    await user.type(screen.getByLabelText('Model (or * for any):'), 'gpt-4o');
    await user.type(screen.getByLabelText('Input $ / Mtok:'), '-1');
    await user.type(screen.getByLabelText('Output $ / Mtok:'), '2');
    await user.click(screen.getByRole('button', { name: 'Save Pricing' }));

    expect(screen.getByRole('status')).toHaveTextContent('Prices must be non-negative numbers');
    expect(mockSavePricing).not.toHaveBeenCalled();
  });

  it('saves a trimmed row, clears the form and refreshes the console', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderPricing(onRefresh);
    await screen.findByText('gpt-4o');

    await user.selectOptions(screen.getByLabelText('Provider:'), 'p1');
    await user.type(screen.getByLabelText('Model (or * for any):'), '  gpt-4o-mini ');
    await user.type(screen.getByLabelText('Input $ / Mtok:'), '0.25');
    await user.type(screen.getByLabelText('Output $ / Mtok:'), '1.5');
    await user.click(screen.getByRole('button', { name: 'Save Pricing' }));

    expect(await screen.findByText('Pricing saved')).toBeInTheDocument();
    expect(mockSavePricing).toHaveBeenCalledWith({
      provider_id: 'p1',
      model: 'gpt-4o-mini',
      input_per_mtok: 0.25,
      output_per_mtok: 1.5,
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    // The form is cleared for the next row.
    expect(screen.getByLabelText('Model (or * for any):')).toHaveValue('');
    // Reloaded after the save.
    await waitFor(() => expect(mockFetchPricing).toHaveBeenCalledTimes(2));
  });

  it('deletes a row only after the confirmation dialog is accepted', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderPricing(onRefresh);
    await screen.findByText('gpt-4o');

    await user.click(screen.getByRole('button', { name: 'Delete pricing for p1 gpt-4o' }));
    expect(screen.getByRole('dialog', { name: 'Delete pricing row?' })).toBeInTheDocument();
    expect(mockDeletePricing).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockDeletePricing).toHaveBeenCalledWith('pr1'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Delete pricing row?' })).not.toBeInTheDocument()
    );
  });

  it('surfaces a load failure instead of an empty table', async () => {
    mockFetchPricing.mockRejectedValueOnce(new Error('pricing unavailable'));
    renderPricing();

    expect(await screen.findByText('Error: pricing unavailable')).toBeInTheDocument();
  });
});
