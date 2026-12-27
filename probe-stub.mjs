process.env.DSH_HOME = 'C:/Users/JA093188/AppData/Local/Temp/roam-dbg-' + Date.now();
const m = await import('./plugins/dsh-roam/index.js?dbg=1');
const reg = new Map();
const ctx = { tools: { register: (d) => reg.set(d.name, d) } };
try {
  const dispose = await m.apply(ctx);
  console.log('apply ok, tools =', reg.size, [...reg.keys()].join(','));
} catch (e) {
  console.log('apply 抛错:', e.message);
}
console.log('stub info:', JSON.stringify(m.info?.()));
