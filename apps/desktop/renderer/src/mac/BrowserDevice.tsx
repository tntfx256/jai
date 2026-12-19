/**
 * The Browser pane's device size: the bar that names the device a tab is drawn as, and the box that stands in for its page on the design
 * boards (docs/design/browser-pane.md, "Device size"). The app renders the bar; `DeviceStage` is for the boards only.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@jai/ui/components/ui/button";
import { Input } from "@jai/ui/components/ui/input";
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from "@jai/ui/components/ui/native-select";
import { RotateCwSquare, X } from "lucide-react";
import {
  DEVICES,
  MAX_SIDE,
  MIN_SIDE,
  deviceScale,
  type DeviceId,
} from "../../../src/browser-devices.ts";

/** A preset's id, or a size of one's own. */
export type BarDevice = DeviceId | "custom";

export type DeviceBarProps = {
  device: BarDevice;
  width: number;
  height: number;
  /** 1 is actual size; the bar says nothing then. */
  scale?: number;
  /** The site has answered for another user agent: a press of Reload asks it again. */
  reload?: boolean;
  /** Design boards only: what a field holds as typed, already refused. */
  draft?: { width?: string; height?: string };
  onDevice?: (id: BarDevice | "") => void;
  onRotate?: () => void;
  onSize?: (width: number, height: number) => void;
  onReload?: () => void;
};

const groups = ["Phones", "Tablets", "Computers"] as const;

const allowed = (text: string) =>
  /^\d+$/.test(text) && Number(text) >= MIN_SIDE && Number(text) <= MAX_SIDE;

/** One strip above the page, only while the tab has a device: what it is, its size, rotate, and back to the pane's own size. */
export function DeviceBar({
  device,
  width,
  height,
  scale = 1,
  reload,
  draft,
  onDevice,
  onSize,
  onRotate,
  onReload,
}: DeviceBarProps) {
  // A preset turns only where its other way up was measured.
  const turns = device === "custom" || "landscape" in DEVICES[device];
  // A field keeps what is typed: the page changes on Enter or on leaving it, never on the way there.
  const applied = `${width}x${height}`;
  const asGiven = { from: applied, width: String(width), height: String(height), refused: false };
  const [fields, setFields] = useState(() => ({
    ...asGiven,
    width: draft?.width ?? asGiven.width,
    height: draft?.height ?? asGiven.height,
    refused: draft !== undefined,
  }));
  if (fields.from !== applied) setFields(asGiven);
  const commit = () => {
    const good = allowed(fields.width) && allowed(fields.height);
    setFields((current) => ({ ...current, refused: !good }));
    if (good && (Number(fields.width) !== width || Number(fields.height) !== height))
      onSize?.(Number(fields.width), Number(fields.height));
  };
  const field = (side: "width" | "height", label: string) => (
    <Input
      className="br-device-field"
      aria-label={label}
      aria-invalid={(fields.refused && !allowed(fields[side])) || undefined}
      inputMode="numeric"
      value={fields[side]}
      onChange={(event) => {
        const text = event.target.value;
        setFields((current) => ({ ...current, [side]: text }));
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          setFields(asGiven);
        }
      }}
    />
  );
  return (
    <div className="br-strip br-device-bar" role="group" aria-label="Device size">
      <NativeSelect
        size="sm"
        className="br-device-select"
        aria-label="Device"
        value={device}
        onChange={(event) => onDevice?.(event.target.value as BarDevice | "")}
      >
        <NativeSelectOption value="">Fit Pane</NativeSelectOption>
        {groups.map((group) => (
          <NativeSelectOptGroup key={group} label={group}>
            {Object.entries(DEVICES)
              .filter(([, value]) => value.group === group)
              .map(([id, value]) => (
                <NativeSelectOption key={id} value={id}>
                  {value.name}
                </NativeSelectOption>
              ))}
          </NativeSelectOptGroup>
        ))}
        <NativeSelectOption value="custom">Custom</NativeSelectOption>
      </NativeSelect>
      <span className="br-device-size">
        {field("width", "Width")}
        <span aria-hidden="true">×</span>
        {field("height", "Height")}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="br-btn"
          aria-label="Rotate"
          title="Rotate"
          disabled={!turns}
          onClick={onRotate}
        >
          <RotateCwSquare size={15} aria-hidden="true" />
        </Button>
      </span>
      <span className="br-device-end">
        {scale < 1 && (
          <span className="br-device-scale" title="Shown scaled down to fit the pane">
            {Math.floor(scale * 100)}%
          </span>
        )}
        {reload && (
          <Button type="button" variant="outline" size="xs" onClick={onReload}>
            Reload for This Device
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="br-btn"
          aria-label="Fit Pane"
          title="Fit Pane"
          onClick={() => onDevice?.("")}
        >
          <X size={15} aria-hidden="true" />
        </Button>
      </span>
      {fields.refused && !(allowed(fields.width) && allowed(fields.height)) && (
        <span className="br-device-error" role="alert">
          A width or height is from 100 to 8,192.
        </span>
      )}
    </div>
  );
}

/** Design boards only: a sketch centred in the page area as the main process would fit a device's view (`deviceScale`). */
export function DeviceStage({
  width,
  height,
  onScale,
  children,
}: {
  width: number;
  height: number;
  /** What the bar says beside the size. */
  onScale?: (scale: number) => void;
  children: ReactNode;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const element = stage.current;
    if (!element) return;
    const measure = () => {
      const next = deviceScale(
        { width: element.clientWidth, height: element.clientHeight },
        { width, height },
      );
      setScale(next);
      onScale?.(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [width, height, onScale]);
  return (
    <div className="br-stage" ref={stage}>
      <div className="br-stage-box" style={{ width: width * scale, height: height * scale }}>
        <div className="br-stage-page" style={{ width, height, transform: `scale(${scale})` }}>
          {children}
        </div>
      </div>
    </div>
  );
}
