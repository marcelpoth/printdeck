import type { Field } from '../ui';

export const STAGE_LABEL: Record<string, string> = { idea: 'Idea', testing: 'Testing', ready: 'Ready', published: 'Published', retired: 'Retired' };
export const STAGE_KIND: Record<string, string> = { idea: 'muted', testing: 'warn', ready: 'info', published: 'ok', retired: 'muted' };
export const PROJECT_FIELDS: Field[] = [
  { key: 'name', label: 'Name', required: true, full: true },
  { key: 'category', label: 'Category', placeholder: 'Kitchen, tools…' },
  { key: 'stage', label: 'Status', type: 'select', options: Object.entries(STAGE_LABEL).map(([value, label]) => ({ value, label })) },
  { key: 'tags', label: 'Tags', placeholder: 'functional, gift', hint: 'Separate tags with commas.' },
  { key: 'location', label: 'Finished ones stored in', placeholder: 'Shelf B' },
  { key: 'link', label: 'Link', placeholder: 'https://makerworld.com/…' },
  { key: 'licence', label: 'Licence', placeholder: 'Own design, CC BY…' },
  { key: 'description', label: 'Notes', type: 'textarea' },
];
