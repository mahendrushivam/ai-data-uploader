import type { ColumnDiff, TemplateDiff } from '@datadesk/shared/templateChanges';
import { describeRule } from '../lib/ai';
import { TYPE_DEFS } from '../lib/columnTypes';

const STATUS = {
  added: { row: 'd-add', tag: 'add', label: 'NEW' },
  changed: { row: 'd-mod', tag: 'mod', label: 'CHANGED' },
  removed: { row: 'd-del', tag: 'del', label: 'REMOVED' },
  unchanged: { row: '', tag: '', label: '' },
} as const;

const was = (d: ColumnDiff, field: string) => d.fields.find((f) => f.field === field);

/**
 * A suggestion previewed in the column table (screen 14): new columns green, changed amber (old values struck
 * through), removed red in their old place. Read-only: the suggestion isn't in the draft until it is applied.
 */
export function DiffTable({ diff }: { diff: TemplateDiff }) {
  return (
    <table className="list-table builder-table diff-table" data-testid="diff-table">
      <thead>
        <tr>
          <th className="c-move" />
          <th className="c-name">Column name</th>
          <th className="c-type">Type</th>
          <th className="c-req">Required</th>
          <th className="c-alias">Also matches headers</th>
          <th className="c-rules">Rules</th>
        </tr>
      </thead>
      <tbody>
        {diff.columns.map((d) => {
          const s = STATUS[d.status];
          const c = d.column;
          const type = was(d, 'type');
          const required = was(d, 'required');
          const name = was(d, 'name');
          const aliases = was(d, 'aliases');
          return (
            <tr key={`${d.key}-${d.status}`} className={s.row} data-testid={`diff-row-${d.key}`}>
              <td className="muted">{d.moved ? '↕' : ''}</td>
              <td>
                {name && <span className="was">{String(name.before)}</span>}
                <strong className="cname">{c.name}</strong>
                {s.label && <span className={`dtag ${s.tag}`}>{s.label}</span>}
              </td>
              <td>
                {type && <span className="was">{TYPE_DEFS[type.before as keyof typeof TYPE_DEFS]?.label}</span>}
                <span className={`htype t-${c.type}`}>{TYPE_DEFS[c.type].icon}</span> {TYPE_DEFS[c.type].label}
                {c.type === 'multiselect' && <span className="muted small"> split by {c.delimiter}</span>}
              </td>
              <td>
                {required && <span className="was">{required.before ? 'yes' : 'no'}</span>}
                {c.required ? 'yes' : 'no'}
              </td>
              <td className="small">
                {aliases && <span className="was">{(aliases.before as string[]).join(', ') || 'none'}</span>}
                {c.aliases.join(', ') || <span className="muted">–</span>}
              </td>
              <td className="small">
                {c.rules.length === 0 && !d.rules.length && <span className="muted">–</span>}
                {c.rules.map((r) => {
                  const change = d.status !== 'added' && d.rules.find((x) => x.type === r.type);
                  return (
                    <div key={r.type} className={change ? (change.status === 'added' ? 'ai' : 'strong') : ''}>
                      {change ? (change.status === 'added' ? '+ ' : '~ ') : ''}
                      {describeRule(r)}
                    </div>
                  );
                })}
                {d.rules
                  .filter((x) => x.status === 'removed')
                  .map((x) => (
                    <div key={`rm-${x.type}`} className="was">
                      {describeRule(x.before!)}
                    </div>
                  ))}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
