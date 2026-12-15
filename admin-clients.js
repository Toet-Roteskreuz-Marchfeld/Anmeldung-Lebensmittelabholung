function initClients() {
  const loginSection = document.getElementById('login-section');
  const clientsSection = document.getElementById('clients-section');
  const loginForm = document.getElementById('admin-login-form');
  const loginMessage = document.getElementById('login-message');
  const searchInput = document.getElementById('client-search');
  const newClientButton = document.getElementById('new-client-button');
  const clientForm = document.getElementById('client-form');
  const cancelButton = document.getElementById('client-cancel-button');
  const formMessage = document.getElementById('client-form-message');
  const clientsBody = document.getElementById('clients-body');

  if (!loginForm || !clientsSection) {
    return;
  }

  let clients = [];
  let gruppen = [];
  // Nummer -> 'ja' | 'nein': die zuletzt gespeicherte Antwort der aktuellen Periode.
  let attendanceByFamily = new Map();
  const gruppeSelect = document.getElementById('client-gruppe');
  const attendanceMessage = document.getElementById('attendance-message');

  document.getElementById('attendance-period').textContent =
    'Antworten für die Ausgabe am ' + formatPeriodLabel() + '.';

  function showClients() {
    loginSection.classList.add('hidden');
    clientsSection.classList.remove('hidden');
    loadGruppen().then(loadClients);
  }

  function showLogin() {
    clientsSection.classList.add('hidden');
    loginSection.classList.remove('hidden');
    loginForm.reset();
  }

  requireSession(showClients, showLogin);

  wireLoginForm({
    form: loginForm,
    message: loginMessage,
    emailInput: document.getElementById('admin-email'),
    onSuccess: showClients
  });

  function resetForm() {
    clientForm.reset();
    document.getElementById('client-id').value = '';
    clientForm.classList.add('hidden');
    setStatus(formMessage, '', null);
  }

  newClientButton.addEventListener('click', function () {
    resetForm();
    clientForm.classList.remove('hidden');
  });

  cancelButton.addEventListener('click', function () {
    resetForm();
  });

  function fillForm(client) {
    document.getElementById('client-id').value = client.id;
    document.getElementById('client-nummer').value = client.nummer;
    document.getElementById('client-knr').value = client.k_nr ?? '';
    document.getElementById('client-ean').value = client.ean ?? '';
    gruppeSelect.value = client.gruppe ?? '';
    document.getElementById('client-name').value = client.name;
    document.getElementById('client-telefon').value = client.telefon ?? '';
    document.getElementById('client-email').value = client.email ?? '';
    document.getElementById('client-aktiv').checked = client.aktiv;
    document.getElementById('client-ew').value = client.ew;
    document.getElementById('client-ki').value = client.ki;
    document.getElementById('client-hund').value = client.hund;
    document.getElementById('client-katze').value = client.katze;
    document.getElementById('client-gf').checked = client.gf;
    document.getElementById('client-ep').checked = client.ep;
    document.getElementById('client-musl').checked = client.musl;
    document.getElementById('client-sonstiges').value = client.sonstiges ?? '';
    clientForm.classList.remove('hidden');
  }

  clientForm.addEventListener('submit', async function (event) {
    event.preventDefault();

    const id = document.getElementById('client-id').value;
    const ean = document.getElementById('client-ean').value.trim();

    if (ean && !isValidEan(ean)) {
      setStatus(formMessage, 'Der EAN ist ungültig (Länge oder Prüfziffer stimmt nicht).', 'error');
      return;
    }

    const payload = {
      nummer: Number(document.getElementById('client-nummer').value),
      k_nr: Number(document.getElementById('client-knr').value) || null,
      ean: ean || null,
      gruppe: Number(gruppeSelect.value) || null,
      name: document.getElementById('client-name').value.trim(),
      telefon: document.getElementById('client-telefon').value.trim() || null,
      email: document.getElementById('client-email').value.trim() || null,
      aktiv: document.getElementById('client-aktiv').checked,
      ew: Number(document.getElementById('client-ew').value) || 0,
      ki: Number(document.getElementById('client-ki').value) || 0,
      hund: Number(document.getElementById('client-hund').value) || 0,
      katze: Number(document.getElementById('client-katze').value) || 0,
      gf: document.getElementById('client-gf').checked,
      ep: document.getElementById('client-ep').checked,
      musl: document.getElementById('client-musl').checked,
      sonstiges: document.getElementById('client-sonstiges').value.trim() || null
    };

    const submitButton = clientForm.querySelector('button[type="submit"]');
    submitButton.disabled = true;

    const { error } = id
      ? await supabaseClient.from('clients').update(payload).eq('id', id)
      : await supabaseClient.from('clients').insert(payload);

    submitButton.disabled = false;

    if (error) {
      console.error('Supabase clients save error:', error);
      setStatus(formMessage, 'Fehler beim Speichern. Sind Nummer, K-Nr. oder EAN bereits vergeben?', 'error');
      return;
    }

    resetForm();
    await loadClients();
  });

  clientsBody.addEventListener('click', async function (event) {
    const editId = event.target.dataset.editId;
    const deleteId = event.target.dataset.deleteId;
    const cardId = event.target.dataset.cardId;
    const attendId = event.target.dataset.attendId;

    if (attendId) {
      const client = clients.find((c) => String(c.id) === attendId);
      if (client) {
        await setAttendance(client, event.target.dataset.attendValue);
      }
      return;
    }

    if (cardId) {
      const client = clients.find((c) => String(c.id) === cardId);
      if (client && !client.ean) {
        window.alert('Für diesen Klienten ist noch kein EAN hinterlegt.');
      } else if (client) {
        printFamilyCard(client);
      }
      return;
    }

    if (editId) {
      const client = clients.find((c) => String(c.id) === editId);
      if (client) {
        fillForm(client);
      }
      return;
    }

    if (deleteId) {
      const confirmed = window.confirm('Diesen Klienten wirklich löschen?');
      if (!confirmed) {
        return;
      }

      const { error } = await supabaseClient.from('clients').delete().eq('id', deleteId);

      if (error) {
        console.error('Supabase clients delete error:', error);
        return;
      }

      await loadClients();
    }
  });

  searchInput.addEventListener('input', function () {
    renderClients(filterClients(searchInput.value));
  });

  function filterClients(query) {
    const q = query.trim().toLowerCase();
    if (!q) {
      return clients;
    }
    return clients.filter(
      (c) =>
        String(c.nummer).includes(q) ||
        (c.name || '').toLowerCase().includes(q) ||
        (c.telefon || '').toLowerCase().includes(q) ||
        (c.email || '').toLowerCase().includes(q)
    );
  }

  const ATTENDANCE_LABELS = { ja: 'Kommt', nein: 'Kommt nicht' };

  // Zusage/Absage für die aktuelle Periode händisch eintragen, z. B. wenn die
  // Mail einen Klienten nicht erreicht. Wirkt wie der Klick auf den Mail-Link
  // (siehe supabase/sql/005-admin-zusage.sql).
  async function setAttendance(client, value) {
    const label = value === 'ja' ? 'Zusage' : 'Absage';
    const confirmed = window.confirm(
      `${label} für Nr. ${client.nummer} ${client.name} für die Ausgabe am ${formatPeriodLabel()} eintragen?`
    );

    if (!confirmed) {
      return;
    }

    const { error } = await supabaseClient.rpc('admin_set_attendance', {
      p_family_number: client.nummer,
      p_attendance: value
    });

    if (error) {
      console.error('Supabase admin_set_attendance error:', error);
      setStatus(attendanceMessage, `${label} für Nr. ${client.nummer} konnte nicht gespeichert werden.`, 'error');
      return;
    }

    setStatus(attendanceMessage, `${label} für Nr. ${client.nummer} ${client.name} eingetragen.`, 'success');
    await loadAttendance();
    renderClients(filterClients(searchInput.value));
  }

  async function loadAttendance() {
    const { data, error } = await supabaseClient.rpc('admin_attendance_status');

    if (error) {
      console.error('Supabase admin_attendance_status error:', error);
      attendanceByFamily = new Map();
      return;
    }

    attendanceByFamily = new Map((data || []).map((r) => [r.family_number, r.attendance]));
  }

  function renderClients(list) {
    if (list.length === 0) {
      clientsBody.innerHTML = '<tr><td colspan="18">Keine Klienten gefunden.</td></tr>';
      return;
    }

    clientsBody.innerHTML = list
      .map(
        (c) => `
        <tr>
          <td>${c.nummer}</td>
          <td>${c.k_nr ?? ''}</td>
          <td>${c.ean ?? ''}</td>
          <td>${c.gruppe ?? ''}</td>
          <td>${c.name}</td>
          <td>${c.telefon ?? ''}</td>
          <td>${c.email ?? ''}</td>
          <td>${c.aktiv ? 'Ja' : ''}</td>
          <td>${c.ew}</td>
          <td>${c.ki}</td>
          <td>${c.gf ? 'Ja' : ''}</td>
          <td>${c.ep ? 'Ja' : ''}</td>
          <td>${c.musl ? 'Ja' : ''}</td>
          <td>${c.hund}</td>
          <td>${c.katze}</td>
          <td>${c.sonstiges ?? ''}</td>
          <td>${ATTENDANCE_LABELS[attendanceByFamily.get(c.nummer)] ?? ''}</td>
          <td class="row-actions">
            <button type="button" class="secondary small" data-attend-id="${c.id}" data-attend-value="ja">Zusage</button>
            <button type="button" class="secondary small" data-attend-id="${c.id}" data-attend-value="nein">Absage</button>
            <button type="button" class="secondary small" data-card-id="${c.id}">Karte</button>
            <button type="button" class="secondary small" data-edit-id="${c.id}">Bearbeiten</button>
            <button type="button" class="secondary small" data-delete-id="${c.id}">Löschen</button>
          </td>
        </tr>`
      )
      .join('');
  }

  async function loadGruppen() {
    const { data, error } = await supabaseClient
      .from('gruppen')
      .select('nummer, name, abholzeit')
      .order('nummer', { ascending: true });

    if (error) {
      console.error('Supabase gruppen load error:', error);
      return;
    }

    gruppen = data || [];
    gruppeSelect.innerHTML =
      '<option value="">Keine Gruppe</option>' +
      gruppen
        .map((g) => `<option value="${g.nummer}">${g.name} (${String(g.abholzeit).slice(0, 5)} Uhr)</option>`)
        .join('');
  }

  async function loadClients() {
    const { data, error } = await supabaseClient
      .from('clients')
      .select('*')
      .order('nummer', { ascending: true });

    if (error) {
      console.error('Supabase clients load error:', error);
      clientsBody.innerHTML = '<tr><td colspan="18">Fehler beim Laden der Klienten.</td></tr>';
      return;
    }

    clients = data || [];
    await loadAttendance();
    renderClients(filterClients(searchInput.value));
  }
}

window.addEventListener('DOMContentLoaded', function () {
  initClients();
});
