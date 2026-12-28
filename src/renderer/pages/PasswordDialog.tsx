import { useState } from 'react';
import { call } from '../api';
import { Btn, Modal, TextInput, useAct, useApp } from '../ui';

/** Change the signed-in user's own password. Used by Settings → Security and by the sidebar (roles that have no Settings page). */
export function PasswordForm({ onDone }: { onDone?: () => void }) {
  const { tr } = useApp(); const act = useAct();
  const [p, setP] = useState({ oldPassword: '', newPassword: '' });
  return <>
    <div className="grid"><TextInput label={tr('الحالية', 'Current')} type="password" value={p.oldPassword} onChange={(v) => setP({ ...p, oldPassword: v })} ltr /><TextInput label={tr('الجديدة', 'New')} type="password" value={p.newPassword} onChange={(v) => setP({ ...p, newPassword: v })} ltr /></div>
    <Btn kind="primary" onClick={async () => { const r = await act(() => call('auth:changePassword', p), tr('تم التغيير', 'Password changed')); if (r) { setP({ oldPassword: '', newPassword: '' }); onDone?.(); } }}>{tr('تغيير', 'Change')}</Btn>
  </>;
}

export function PasswordDialog({ onClose }: { onClose: () => void }) {
  const { tr } = useApp();
  return <Modal title={tr('تغيير كلمة المرور', 'Change password')} onClose={onClose}><PasswordForm onDone={onClose} /></Modal>;
}
