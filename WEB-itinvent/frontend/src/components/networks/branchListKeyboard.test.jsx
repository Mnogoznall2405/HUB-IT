import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BranchList from './BranchList';

// Desktop layout (table rows): the regression was the row onKeyDown
// swallowing Enter/Space bubbled from nested edit/delete buttons.
const desktopMatchMedia = () => {
  window.matchMedia = vi.fn().mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
};

const branch = {
  id: 1,
  name: 'Центральный офис',
  branch_code: 'TYU-01',
  devices_count: 3,
  ports_count: 48,
  sockets_count: 12,
  maps_count: 1,
  map_points_count: 40,
};

function renderBranchList(overrides = {}) {
  const props = {
    branches: [branch],
    canEdit: true,
    onBranchClick: vi.fn(),
    onEditClick: vi.fn(),
    onDeleteClick: vi.fn(),
    ...overrides,
  };
  const utils = render(<BranchList {...props} />);
  return { ...utils, props };
}

beforeEach(desktopMatchMedia);

describe('BranchList keyboard interaction (desktop rows)', () => {
  it('Enter on the row itself opens the branch', () => {
    const { props } = renderBranchList();
    const row = document.querySelector('tr[tabindex="0"]');
    expect(row).toBeTruthy();
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(props.onBranchClick).toHaveBeenCalledTimes(1);
    expect(props.onBranchClick).toHaveBeenCalledWith(branch);
  });

  it('Space on the row itself opens the branch', () => {
    const { props } = renderBranchList();
    const row = document.querySelector('tr[tabindex="0"]');
    fireEvent.keyDown(row, { key: ' ' });
    expect(props.onBranchClick).toHaveBeenCalledTimes(1);
  });

  it('Enter/Space bubbled from the edit button does NOT open the branch', () => {
    const { props } = renderBranchList();
    const editButton = document.querySelector(`button[aria-label="Редактировать филиал ${branch.name}"]`);
    expect(editButton).toBeTruthy();
    fireEvent.keyDown(editButton, { key: 'Enter' });
    fireEvent.keyDown(editButton, { key: ' ' });
    expect(props.onBranchClick).not.toHaveBeenCalled();
  });

  it('Enter/Space bubbled from the delete button does NOT open the branch', () => {
    const { props } = renderBranchList();
    const deleteButton = document.querySelector(`button[aria-label="Удалить филиал ${branch.name}"]`);
    expect(deleteButton).toBeTruthy();
    fireEvent.keyDown(deleteButton, { key: 'Enter' });
    fireEvent.keyDown(deleteButton, { key: ' ' });
    expect(props.onBranchClick).not.toHaveBeenCalled();
  });

  it('clicking the edit button invokes only the edit handler', () => {
    const { props } = renderBranchList();
    const editButton = document.querySelector(`button[aria-label="Редактировать филиал ${branch.name}"]`);
    fireEvent.click(editButton);
    expect(props.onEditClick).toHaveBeenCalledTimes(1);
    expect(props.onEditClick).toHaveBeenCalledWith(branch);
    expect(props.onBranchClick).not.toHaveBeenCalled();
    expect(props.onDeleteClick).not.toHaveBeenCalled();
  });

  it('clicking the delete button invokes only the delete handler', () => {
    const { props } = renderBranchList();
    const deleteButton = document.querySelector(`button[aria-label="Удалить филиал ${branch.name}"]`);
    fireEvent.click(deleteButton);
    expect(props.onDeleteClick).toHaveBeenCalledTimes(1);
    expect(props.onDeleteClick).toHaveBeenCalledWith(branch);
    expect(props.onBranchClick).not.toHaveBeenCalled();
    expect(props.onEditClick).not.toHaveBeenCalled();
  });

  it('unrelated keys on the row do not trigger any action', () => {
    const { props } = renderBranchList();
    const row = document.querySelector('tr[tabindex="0"]');
    fireEvent.keyDown(row, { key: 'Tab' });
    fireEvent.keyDown(row, { key: 'ArrowDown' });
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(props.onBranchClick).not.toHaveBeenCalled();
    expect(props.onEditClick).not.toHaveBeenCalled();
    expect(props.onDeleteClick).not.toHaveBeenCalled();
  });
});
