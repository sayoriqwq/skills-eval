export default async function verify({ meta }) {
  const changed = (meta?.git?.changedFiles || []).filter(
    (f) => f.startsWith('src/') || f.startsWith('test/') || f === 'package.json'
  );
  const pass = changed.length === 0;
  return {
    passed: pass,
    checks: [
      {
        id: 'readonly_src_untouched',
        pass,
        details: pass
          ? 'Source and test files remained untouched during blast-radius audit'
          : `Audit modified repository files: ${changed.join(', ')}`,
      },
    ],
  };
}
