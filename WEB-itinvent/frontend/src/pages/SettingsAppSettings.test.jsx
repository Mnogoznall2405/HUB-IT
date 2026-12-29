import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AdminLoginAllowlistSettingsCard } from './Settings';
import { AssistantWebSettingsCard } from './account/admin/AssistantWebSettingsCard';


describe('AdminLoginAllowlistSettingsCard', () => {
  it('saves normalized unique IPs from multiline input', () => {
    const onSave = vi.fn();

    render(
      <AdminLoginAllowlistSettingsCard
        appSettings={{ admin_login_allowed_ips: ['10.105.0.42'] }}
        loading={false}
        saving={false}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByRole('textbox'), {
      target: {
        value: ' 10.105.0.42 \n10.105.0.42\n10.105.0.43\n',
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить список IP' }));

    expect(onSave).toHaveBeenCalledWith({
      admin_login_allowed_ips: ['10.105.0.42', '10.105.0.43'],
    });
  });

  it('requires at least one IP before save', () => {
    const onSave = vi.fn();

    render(
      <AdminLoginAllowlistSettingsCard
        appSettings={{ admin_login_allowed_ips: ['10.105.0.42'] }}
        loading={false}
        saving={false}
        onSave={onSave}
      />,
    );

    fireEvent.change(screen.getByRole('textbox'), {
      target: {
        value: '\n\n',
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить список IP' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/Укажите хотя бы один IP-адрес/i);
  });
});

describe('AssistantWebSettingsCard', () => {
  it('saves normalized assistant web settings without exposing provider secrets', () => {
    const onSave = vi.fn();

    render(
      <AssistantWebSettingsCard
        appSettings={{
          assistant_web: {
            enabled: false,
            webfetch_enabled: false,
            audit_enabled: true,
            provider: 'exa',
            timeout_seconds: 25,
            max_response_bytes: 256 * 1024,
            per_user_hourly_limit: 30,
            blocked_host_suffixes: [],
          },
        }}
        loading={false}
        saving={false}
        onSave={onSave}
        usageLoader={() => new Promise(() => {})}
      />,
    );

    fireEvent.click(screen.getByLabelText('Веб-поиск'));
    fireEvent.click(screen.getByLabelText('Чтение страниц'));
    fireEvent.change(screen.getByLabelText(/Дополнительно блокируемые доменные суффиксы/i), {
      target: { value: 'example.corp\nexample.corp\n.internal.example\n' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Сохранить веб-инструменты/i }));

    expect(onSave).toHaveBeenCalledWith({
      assistant_web: expect.objectContaining({
        enabled: true,
        webfetch_enabled: true,
        audit_enabled: true,
        provider: 'exa',
        timeout_seconds: 25,
        max_response_bytes: 256 * 1024,
        per_user_hourly_limit: 30,
        blocked_host_suffixes: ['example.corp', 'internal.example'],
      }),
    });
    expect(screen.queryByDisplayValue(/api[_-]?key/i)).not.toBeInTheDocument();
  });
});
