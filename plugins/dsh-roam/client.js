/**
 * DSH Roam 的面板：挂在会话输入区（conversation.composer.dock）。
 *
 * 只读展示当前任务清单，5 秒轮询 /roam/tasks（插件本机路由，127.0.0.1）。
 * React 由宿主模块表提供，这里不打包 React、不用 JSX（避免额外构建链）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-roam',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const STATE_COLOR = {
      QUEUED: '#6b7280',
      RUNNING: '#3b82f6',
      WAITING: '#f59e0b',
      PAUSED: '#a855f7',
      COMPLETED: '#22c55e',
      FAILED: '#ef4444',
      CANCELLED: '#64748b',
    };
    const STATE_LABEL = {
      QUEUED: '待办',
      RUNNING: '进行中',
      WAITING: '等待',
      PAUSED: '暂停',
      COMPLETED: '完成',
      FAILED: '失败',
      CANCELLED: '取消',
    };

    function useTasks() {
      const [tasks, setTasks] = React.useState([]);
      const [error, setError] = React.useState(null);
      React.useEffect(() => {
        let alive = true;
        const load = async () => {
          try {
            const response = await fetch('/roam/tasks', { headers: { accept: 'application/json' } });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const payload = await response.json();
            if (!alive) return;
            setTasks(Array.isArray(payload?.data?.items) ? payload.data.items : Array.isArray(payload?.data) ? payload.data : []);
            setError(null);
          } catch (caught) {
            if (alive) setError(String(caught?.message ?? caught));
          }
        };
        void load();
        const timer = setInterval(load, 5000);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, []);
      return { tasks, error };
    }

    function RoamDock() {
      const { tasks, error } = useTasks();
      const active = tasks.filter((task) => task.state === 'RUNNING' || task.state === 'WAITING');
      const shown = (active.length > 0 ? active : tasks).slice(0, 3);

      const style = {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '6px 10px',
        borderRadius: '10px',
        border: '1px solid color-mix(in srgb, currentColor 14%, transparent)',
        fontSize: '12px',
        lineHeight: 1.4,
        minWidth: '220px',
      };

      const header = h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', opacity: 0.75 } },
        h('span', null, 'Roam 任务'),
        h('span', { style: { flex: '0 0 auto' } }, error ? '离线' : `${active.length} 进行中 / ${tasks.length} 总`),
      );

      const rows = shown.map((task) =>
        h(
          'div',
          { key: task.taskId, style: { display: 'flex', gap: '6px', alignItems: 'baseline' } },
          h('span', {
            style: {
              width: '7px',
              height: '7px',
              borderRadius: '999px',
              background: STATE_COLOR[task.state] ?? '#6b7280',
              display: 'inline-block',
              flex: '0 0 auto',
            },
          }),
          h('span', { style: { opacity: 0.85, flex: '0 0 auto' } }, STATE_LABEL[task.state] ?? task.state),
          h(
            'span',
            { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            task.title,
          ),
        ),
      );

      const empty = h(
        'div',
        { style: { opacity: 0.6 } },
        error ? `读取失败：${error}` : '暂无任务（用 roam_task_create 建一个）',
      );

      return h('div', { style, 'data-testid': 'roam-dock' }, header, ...(rows.length > 0 ? rows : [empty]));
    }

    return {
      name: '@local/dsh-roam',
      inject: ['slots'],
      apply(ctx) {
        // 槽位可能在不同版本里换名字；失败要有痕迹，而不是静默什么都不显示
        ctx.slots.inject('conversation.composer.dock', () => {
          try {
            return ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'roam-tasks', order: 20 },
              RoamDock,
            );
          } catch (error) {
            if (typeof console !== 'undefined' && console.warn) {
              console.warn('[dsh-roam] 任务面板注册失败（会话面板槽位不可用）', error);
            }
            return () => {};
          }
        });
      },
    };
  },
});
