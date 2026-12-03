import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Provider, ProviderPreset } from '../types';
import { ProvidersTab } from './ProvidersTab';
import {
  deleteProvider,
  fetchProviderPresets,
  quickAddProvider,
  saveProvider,
  testProviderSpec,
} from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    saveProvider: vi.fn(),
    deleteProvider: vi.fn(),
    draftSpecFromCurl: vi.fn(),
    testProviderSpec: vi.fn(),
    fetchProviderPresets: vi.fn(),
    scanProvider: vi.fn(),
    quickAddProvider: vi.fn(),
  };
});

const mockSaveProvider = vi.mocked(saveProvider);
const mockDeleteProvider = vi.mocked(deleteProvider);
const mockFetchPresets = vi.mocked(fetchProviderPresets);
const mockTestProvider = vi.mocked(testProviderSpec);
const mockQuickAdd = vi.mocked(quickAddProvider);

const presets: ProviderPreset[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    group: 'cloud',
    defaultBase: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    needsKey: true,
    style: 'openai',
    chatPath: '/chat/completions',
    appendV1: false,
  },
  {
    id: 'ollama',
    label: 'Ollama',
    group: 'local',
    defaultBase: 'http://localhost:11434/v1',
    defaultModel: 'llama3',
    needsKey: false,
    style: 'root',
    chatPath: '/chat/completions',
    appendV1: false,
  },
];

const providers: Provider[] = [
  { id: 'p1', name: 'OpenAI', preset: 'openai', spec_yaml: 'id: p1\nname: OpenAI', is_active: 1 },
  {
    id: 'p2',
    name: 'Anthropic',
    preset: 'anthropic',
    spec_yaml: 'id: p2\nname: Anthropic',
    is_active: 1,
  },
];

const renderTab = (onRefresh = vi.fn()) =>
  render(<ProvidersTab providers={providers} onRefresh={onRefresh} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchPresets.mockResolvedValue(presets);
  mockSaveProvider.mockResolvedValue({ success: true, id: 'p1' });
  mockDeleteProvider.mockResolvedValue(true);
  mockTestProvider.mockResolvedValue({
    success: true,
    statusCode: 200,
    latencyMs: 42,
    preparedRequest: { url: 'https://api.openai.com/v1/chat/completions', method: 'POST', headers: {} },
    mappedResponse: { choices: [] },
  });
  mockQuickAdd.mockResolvedValue({
    success: true,
    provider_id: 'p3',
    key_id: null,
    masked_key: null,
    alias_name: 'gpt-4o-mini',
    spec_yaml: '',
  });
});

describe('ProvidersTab', () => {
  it('loads the first provider spec into the editor and switches on selection', async () => {
    const user = userEvent.setup();
    renderTab();

    const editor = screen.getByLabelText('Provider YAML spec');
    expect(editor).toHaveValue('id: p1\nname: OpenAI');

    await user.click(screen.getByText('Anthropic'));
    expect(editor).toHaveValue('id: p2\nname: Anthropic');
  });

  it('saves the edited YAML spec and refreshes the console', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    fireEvent.change(screen.getByLabelText('Provider YAML spec'), {
      target: { value: 'id: edited\nname: Edited' },
    });
    await user.click(screen.getByRole('button', { name: 'Save Spec' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Spec saved successfully!');
    expect(mockSaveProvider).toHaveBeenCalledWith('id: edited\nname: Edited');
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('requires a temporary key before running the live spec test', async () => {
    const user = userEvent.setup();
    renderTab();

    const runButton = screen.getByRole('button', { name: 'Test Spec Output' });
    expect(runButton).toBeDisabled();

    await user.type(screen.getByLabelText('Test Upstream API Key:'), 'sk-test');
    await user.click(runButton);

    await waitFor(() =>
      expect(mockTestProvider).toHaveBeenCalledWith(
        'id: p1\nname: OpenAI',
        'sk-test',
        'Write a 1-sentence haiku about speed.',
        undefined
      )
    );
    expect(await screen.findByText('HTTP 200 OK')).toBeInTheDocument();
    expect(screen.getByText('Latency: 42ms')).toBeInTheDocument();
  });

  it('quick-adds the preset provider and pool', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Quick-Add Model' }));
    // The preset fetch applies OpenAI's defaults to the wizard fields.
    const nameInput = screen.getByPlaceholderText('e.g. My OpenAI Account');
    await waitFor(() => expect(nameInput).toHaveValue('OpenAI'));
    await user.click(screen.getByRole('button', { name: 'Add Model & Pool' }));

    await waitFor(() =>
      expect(mockQuickAdd).toHaveBeenCalledWith({
        name: 'OpenAI',
        preset: 'openai',
        base_url: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        api_key: undefined,
        pool_name: 'gpt-4o-mini',
      })
    );
    expect(await screen.findByText(/Added provider "p3" with pool "gpt-4o-mini"/)).toBeInTheDocument();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('deletes a provider after confirmation and clears the editor', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Delete provider OpenAI' }));
    expect(screen.getByRole('dialog', { name: 'Delete provider spec?' })).toBeInTheDocument();
    expect(mockDeleteProvider).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockDeleteProvider).toHaveBeenCalledWith('p1'));
    expect(screen.getByLabelText('Provider YAML spec')).toHaveValue('');
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
