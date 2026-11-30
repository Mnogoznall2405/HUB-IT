import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import AiAgent from './AiAgent';

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/ai-agent']}>
      <AiAgent />
    </MemoryRouter>,
  );
}

describe('AiAgent OpenCode prototype host', () => {
  it('embeds the generated GUI in a strictly sandboxed opaque-origin iframe', () => {
    renderPage();

    const frame = screen.getByTitle('OpenCode GUI prototype (mock backend)');
    expect(frame).toHaveAttribute('src', '/opencode-gui/');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  });

  it('states visibly that the backend is mocked and no real execution is available', () => {
    renderPage();

    expect(screen.getByText('AI-агент OpenCode')).toBeInTheDocument();
    expect(screen.getByText(/полностью mock backend/i)).toBeInTheDocument();
    expect(screen.getByText('MOCK')).toBeInTheDocument();
  });
});
