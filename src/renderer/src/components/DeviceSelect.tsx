import { Icon, type IconName } from './Icon';

interface Props {
  icon: IconName;
  label: string;
  devices: MediaDeviceInfo[];
  value: string;
  onChange(id: string): void;
  emptyText: string;
}

// Seletor de dispositivo com ícone. O valor vazio significa "padrão do sistema".
export function DeviceSelect({ icon, label, devices, value, onChange, emptyText }: Props) {
  const current = devices.some((d) => d.deviceId === value) ? value : '';
  return (
    <label className="device-select">
      <Icon name={icon} size={18} />
      <span className="sr-only">{label}</span>
      <select
        value={current}
        onChange={(e) => onChange(e.target.value)}
        disabled={devices.length === 0}
      >
        {devices.length === 0 && <option value="">{emptyText}</option>}
        {devices.length > 0 && <option value="">Padrão do sistema</option>}
        {devices
          .filter((d) => d.deviceId !== 'default' && d.deviceId !== '')
          .map((d, i) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label || `${label} ${i + 1}`}
            </option>
          ))}
      </select>
    </label>
  );
}
