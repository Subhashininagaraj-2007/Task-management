const state = {
  token: localStorage.getItem('taskdesk.token'),
  user: JSON.parse(localStorage.getItem('taskdesk.user') || 'null'),
  tasks: [],
  filter: 'all',
  search: '',
  editingId: null,
  eventSource: null,
  authMode: 'login'
};

const els = {
  authView: document.querySelector('#authView'),
  appView: document.querySelector('#appView'),
  authTitle: document.querySelector('#authTitle'),
  authForm: document.querySelector('#authForm'),
  loginTab: document.querySelector('#loginTab'),
  registerTab: document.querySelector('#registerTab'),
  nameField: document.querySelector('#nameField'),
  nameInput: document.querySelector('#nameInput'),
  emailInput: document.querySelector('#emailInput'),
  passwordInput: document.querySelector('#passwordInput'),
  authSubmit: document.querySelector('#authSubmit'),
  authMessage: document.querySelector('#authMessage'),
  userLine: document.querySelector('#userLine'),
  logoutButton: document.querySelector('#logoutButton'),
  taskForm: document.querySelector('#taskForm'),
  taskFormTitle: document.querySelector('#taskFormTitle'),
  cancelEditButton: document.querySelector('#cancelEditButton'),
  taskTitle: document.querySelector('#taskTitle'),
  taskDescription: document.querySelector('#taskDescription'),
  taskStatus: document.querySelector('#taskStatus'),
  taskPriority: document.querySelector('#taskPriority'),
  taskDueDate: document.querySelector('#taskDueDate'),
  taskSubmit: document.querySelector('#taskSubmit'),
  taskMessage: document.querySelector('#taskMessage'),
  searchInput: document.querySelector('#searchInput'),
  taskList: document.querySelector('#taskList'),
  statTotal: document.querySelector('#statTotal'),
  statActive: document.querySelector('#statActive'),
  statDone: document.querySelector('#statDone'),
  statDue: document.querySelector('#statDue')
};

const statusLabels = {
  todo: 'To do',
  'in-progress': 'In progress',
  done: 'Done'
};

const priorityLabels = {
  low: 'Low',
  medium: 'Medium',
  high: 'High'
};

function escapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function setAuthMode(mode) {
  state.authMode = mode;
  const isRegister = mode === 'register';

  els.authTitle.textContent = isRegister ? 'Create account' : 'Sign in';
  els.authSubmit.textContent = isRegister ? 'Create account' : 'Sign in';
  els.nameField.classList.toggle('is-hidden', !isRegister);
  els.nameInput.required = isRegister;
  els.passwordInput.autocomplete = isRegister ? 'new-password' : 'current-password';
  els.loginTab.classList.toggle('is-active', !isRegister);
  els.registerTab.classList.toggle('is-active', isRegister);
  els.authMessage.textContent = '';
}

function showApp() {
  els.authView.classList.add('is-hidden');
  els.appView.classList.remove('is-hidden');
  els.userLine.textContent = state.user ? `${state.user.name} • ${state.user.email}` : '';
}

function showAuth() {
  els.authView.classList.remove('is-hidden');
  els.appView.classList.add('is-hidden');
}

function saveSession({ token, user }) {
  state.token = token;
  state.user = user;
  localStorage.setItem('taskdesk.token', token);
  localStorage.setItem('taskdesk.user', JSON.stringify(user));
}

function clearSession() {
  state.token = null;
  state.user = null;
  state.tasks = [];
  localStorage.removeItem('taskdesk.token');
  localStorage.removeItem('taskdesk.user');
  closeEvents();
}

async function api(path, options = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {})
  };

  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }

  const response = await fetch(path, {
    ...options,
    headers
  });

  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }

  if (!response.ok) {
    throw new Error(payload.error || 'Request failed.');
  }

  return payload;
}

async function verifySession() {
  if (!state.token) {
    showAuth();
    return;
  }

  try {
    const { user } = await api('/api/auth/me');
    state.user = user;
    localStorage.setItem('taskdesk.user', JSON.stringify(user));
    showApp();
    await loadTasks();
    connectEvents();
  } catch {
    clearSession();
    showAuth();
  }
}

async function loadTasks() {
  const { tasks } = await api('/api/tasks');
  state.tasks = tasks;
  renderTasks();
}

function connectEvents() {
  closeEvents();
  if (!state.token || !window.EventSource) {
    return;
  }

  state.eventSource = new EventSource(`/api/events?token=${encodeURIComponent(state.token)}`);
  state.eventSource.addEventListener('tasks:changed', () => {
    loadTasks().catch(() => {});
  });
  state.eventSource.onerror = () => {
    state.eventSource.close();
    setTimeout(connectEvents, 2500);
  };
}

function closeEvents() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function isDueSoon(task) {
  if (!task.dueDate || task.status === 'done') {
    return false;
  }

  const today = new Date();
  const due = new Date(`${task.dueDate}T23:59:59`);
  const nextThreeDays = new Date(today);
  nextThreeDays.setDate(today.getDate() + 3);
  return due <= nextThreeDays;
}

function isOverdue(task) {
  if (!task.dueDate || task.status === 'done') {
    return false;
  }

  return new Date(`${task.dueDate}T23:59:59`) < new Date();
}

function renderStats() {
  const total = state.tasks.length;
  const done = state.tasks.filter((task) => task.status === 'done').length;
  const active = state.tasks.filter((task) => task.status !== 'done').length;
  const dueSoon = state.tasks.filter(isDueSoon).length;

  els.statTotal.textContent = total;
  els.statActive.textContent = active;
  els.statDone.textContent = done;
  els.statDue.textContent = dueSoon;
}

function filteredTasks() {
  const search = state.search.trim().toLowerCase();
  return state.tasks.filter((task) => {
    const matchesFilter = state.filter === 'all' || task.status === state.filter;
    const matchesSearch = !search
      || task.title.toLowerCase().includes(search)
      || task.description.toLowerCase().includes(search);
    return matchesFilter && matchesSearch;
  });
}

function renderTasks() {
  renderStats();
  const tasks = filteredTasks();
  els.taskList.replaceChildren();

  if (tasks.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.tasks.length === 0 ? 'No tasks yet.' : 'No tasks match this view.';
    els.taskList.append(empty);
    return;
  }

  for (const task of tasks) {
    const card = document.createElement('article');
    card.className = `task-card priority-${task.priority}${isOverdue(task) ? ' is-overdue' : ''}`;
    card.dataset.id = task.id;
    card.innerHTML = `
      <div class="task-title-row">
        <div class="task-main">
          <h3>${escapeHtml(task.title)}</h3>
          ${task.description ? `<p class="task-description">${escapeHtml(task.description)}</p>` : ''}
        </div>
      </div>
      <div class="task-meta">
        <span class="pill status-${task.status}">${statusLabels[task.status]}</span>
        <span class="pill priority-${task.priority}">${priorityLabels[task.priority]} priority</span>
        ${task.dueDate ? `<span class="pill">${formatDate(task.dueDate)}</span>` : ''}
        ${isOverdue(task) ? '<span class="pill priority-high">Overdue</span>' : ''}
      </div>
      <div class="task-actions">
        <select data-action="status" aria-label="Change task status">
          <option value="todo"${task.status === 'todo' ? ' selected' : ''}>To do</option>
          <option value="in-progress"${task.status === 'in-progress' ? ' selected' : ''}>In progress</option>
          <option value="done"${task.status === 'done' ? ' selected' : ''}>Done</option>
        </select>
        <button class="plain-btn" type="button" data-action="edit">Edit</button>
        <button class="danger-btn" type="button" data-action="delete">Delete</button>
      </div>
    `;
    els.taskList.append(card);
  }
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(new Date(`${value}T12:00:00`));
}

function resetTaskForm() {
  state.editingId = null;
  els.taskForm.reset();
  els.taskStatus.value = 'todo';
  els.taskPriority.value = 'medium';
  els.taskFormTitle.textContent = 'New task';
  els.taskSubmit.textContent = 'Add task';
  els.cancelEditButton.classList.add('is-hidden');
  els.taskMessage.textContent = '';
}

function startEdit(task) {
  state.editingId = task.id;
  els.taskTitle.value = task.title;
  els.taskDescription.value = task.description || '';
  els.taskStatus.value = task.status;
  els.taskPriority.value = task.priority;
  els.taskDueDate.value = task.dueDate || '';
  els.taskFormTitle.textContent = 'Edit task';
  els.taskSubmit.textContent = 'Save changes';
  els.cancelEditButton.classList.remove('is-hidden');
  els.taskTitle.focus();
}

async function submitAuth(event) {
  event.preventDefault();
  els.authMessage.textContent = '';

  const isRegister = state.authMode === 'register';
  const payload = {
    email: els.emailInput.value,
    password: els.passwordInput.value
  };

  if (isRegister) {
    payload.name = els.nameInput.value;
  }

  try {
    const session = await api(isRegister ? '/api/auth/register' : '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    saveSession(session);
    els.authForm.reset();
    showApp();
    await loadTasks();
    connectEvents();
  } catch (error) {
    els.authMessage.textContent = error.message;
  }
}

async function submitTask(event) {
  event.preventDefault();
  els.taskMessage.textContent = '';

  const payload = {
    title: els.taskTitle.value,
    description: els.taskDescription.value,
    status: els.taskStatus.value,
    priority: els.taskPriority.value,
    dueDate: els.taskDueDate.value
  };

  try {
    if (state.editingId) {
      await api(`/api/tasks/${state.editingId}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
    } else {
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }

    resetTaskForm();
    await loadTasks();
  } catch (error) {
    els.taskMessage.textContent = error.message;
  }
}

async function handleTaskListClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) {
    return;
  }

  const card = button.closest('.task-card');
  const task = state.tasks.find((candidate) => candidate.id === card?.dataset.id);
  if (!task) {
    return;
  }

  if (button.dataset.action === 'edit') {
    startEdit(task);
    return;
  }

  if (button.dataset.action === 'delete') {
    await api(`/api/tasks/${task.id}`, { method: 'DELETE' });
    if (state.editingId === task.id) {
      resetTaskForm();
    }
    await loadTasks();
  }
}

async function handleTaskStatusChange(event) {
  const select = event.target.closest('select[data-action="status"]');
  if (!select) {
    return;
  }

  const card = select.closest('.task-card');
  const task = state.tasks.find((candidate) => candidate.id === card?.dataset.id);
  if (!task || task.status === select.value) {
    return;
  }

  await api(`/api/tasks/${task.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: select.value })
  });
  await loadTasks();
}

els.loginTab.addEventListener('click', () => setAuthMode('login'));
els.registerTab.addEventListener('click', () => setAuthMode('register'));
els.authForm.addEventListener('submit', submitAuth);
els.taskForm.addEventListener('submit', submitTask);
els.cancelEditButton.addEventListener('click', resetTaskForm);
els.taskList.addEventListener('click', (event) => {
  handleTaskListClick(event).catch((error) => {
    els.taskMessage.textContent = error.message;
  });
});
els.taskList.addEventListener('change', (event) => {
  handleTaskStatusChange(event).catch((error) => {
    els.taskMessage.textContent = error.message;
    loadTasks().catch(() => {});
  });
});
els.searchInput.addEventListener('input', () => {
  state.search = els.searchInput.value;
  renderTasks();
});
document.querySelectorAll('.segment').forEach((button) => {
  button.addEventListener('click', () => {
    state.filter = button.dataset.filter;
    document.querySelectorAll('.segment').forEach((item) => item.classList.toggle('is-active', item === button));
    renderTasks();
  });
});
els.logoutButton.addEventListener('click', () => {
  clearSession();
  resetTaskForm();
  showAuth();
});

setAuthMode('login');
verifySession();
