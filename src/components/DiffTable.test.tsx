import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { applyChanges, diffTemplates, type TemplateChange } from '@datadesk/shared/templateChanges';
import { detailShape } from '../test/data';
import { DiffTable } from './DiffTable';

const show = (changes: TemplateChange[]) => {
  const base = detailShape();
  render(<DiffTable diff={diffTemplates(base, applyChanges(base, changes).template)} />);
};
const row = (key: string) => screen.getByTestId(`diff-row-${key}`);

describe('DiffTable (screen 14)', () => {
  it('marks renamed, retyped, re-aliased, moved and re-ruled columns, with old values struck through', () => {
    show([
      { op: 'update_column', key: 'ticket_id', set: { name: 'Ticket', type: 'text', aliases: ['id', 'no'] } },
      { op: 'move_column', key: 'confidence', after: '__start__' },
      { op: 'remove_rule', key: 'confidence', ruleType: 'min' },
      { op: 'set_rule', key: 'confidence', rule: { type: 'max', params: { value: 2 }, severity: 'error' } },
      { op: 'set_rule', key: 'label', rule: { type: 'unique', params: {}, severity: 'error' } },
      { op: 'add_column', after: null, column: { key: 'topics', name: 'topics', type: 'multiselect', required: false, delimiter: '|', aliases: [], rules: [] } },
    ]);
    const ticket = row('ticket_id');
    expect(ticket).toHaveClass('d-mod');
    expect(within(ticket).getByText('ticket_id')).toHaveClass('was');
    expect(within(ticket).getByText('Integer')).toHaveClass('was');
    expect(within(ticket).getByText('Ticket #')).toHaveClass('was');
    expect(ticket).toHaveTextContent('id, no');
    expect(within(row('confidence')).getByText('↕')).toBeInTheDocument();
    expect(within(row('confidence')).getByText('Minimum 0.6')).toHaveClass('was');
    expect(within(row('confidence')).getByText('~ Maximum 2')).toHaveClass('strong');
    expect(within(row('label')).getByText('+ Unique')).toHaveClass('ai');
    expect(row('topics')).toHaveTextContent('Multi-value list split by |');
    expect(within(row('topics')).getByText('NEW')).toBeInTheDocument();
  });

  it('unchanged columns have no marker', () => {
    show([]);
    expect(row('label')).not.toHaveClass('d-mod');
    expect(within(row('label')).queryByText('CHANGED')).toBeNull();
  });
});
