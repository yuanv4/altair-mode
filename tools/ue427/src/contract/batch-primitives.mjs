const enumName = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value && !/[\x00-\x1f\x7f-\x9f]/.test(value);
const exact = (value, keys) => keys.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => keys.includes(key));

export function componentScalar(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (value.type === 'enum') return exact(value, ['type', 'enumPath', 'value']) && typeof value.enumPath === 'string' && value.enumPath.length > 0 && value.enumPath.length <= 1024 && value.enumPath.trim() === value.enumPath && !/[\x00-\x1f\x7f-\x9f]/.test(value.enumPath) && value.enumPath.startsWith('/') && enumName(value.value);
  if (!exact(value, ['type', 'value'])) return false;
  if (value.type === 'bool') return typeof value.value === 'boolean';
  if (value.type === 'int') return Number.isInteger(value.value) && value.value >= -2147483648 && value.value <= 2147483647;
  if (value.type === 'float') return typeof value.value === 'number' && Number.isFinite(value.value) && Number.isFinite(Math.fround(value.value));
  if (value.type === 'name' || value.type === 'string') return typeof value.value === 'string' && value.value.length <= 1024 && !/[\x00-\x1f\x7f-\x9f]/.test(value.value);
  return false;
}

// Inspect descriptors before snapshotting so accessors never execute.
export function preflightBatchDescriptor(input) {
  const seen = new WeakSet();
  let remaining = 4096;
  function visit(value, depth) {
    if (--remaining < 0 || depth > 32 || (typeof value === 'string' && value.length > 2048)) throw new TypeError('invalid data batch size');
    if (!value || typeof value !== 'object') return;
    if (seen.has(value)) throw new TypeError('invalid data batch data');
    seen.add(value);
    const array = Array.isArray(value);
    if (array && value.length > 64) throw new TypeError('invalid data batch data');
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (!array && keys.length > 16) throw new TypeError('invalid data batch data');
    for (const key of keys) {
      if (array && key === 'length') continue;
      const descriptor = descriptors[key];
      if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('invalid data batch data');
      visit(descriptor.value, depth + 1);
    }
    seen.delete(value);
  }
  visit(input, 0);
}
