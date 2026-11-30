"use client";

import { useRef, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { maintenanceDateInput, parseMaintenanceDateInput } from "@/lib/maintenance";

export function MaintenanceDateTimeInput({ value, disabled, onChange }: {
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(() => new Date());
  const selected = parseMaintenanceDateInput(value);
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const firstDay = new Date(month);
  firstDay.setDate(1);
  const offset = (firstDay.getDay() + 6) % 7;
  const lastDay = new Date(firstDay);
  lastDay.setMonth(monthIndex + 1, 0);
  const days = lastDay.getDate();

  function chooseDay(day: number) {
    const date = new Date(month);
    date.setDate(day);
    // Keep the entered 24-hour time when choosing a different date.
    const time = / ([01]\d|2[0-3]):[0-5]\d$/.exec(value)?.[0] ?? maintenanceDateInput(new Date().toISOString()).slice(10);
    onChange(maintenanceDateInput(date.toISOString()).slice(0, 10) + time);
    setOpen(false);
    input.current?.focus();
  }

  function moveMonth(delta: number) {
    const date = new Date(month);
    date.setMonth(monthIndex + delta, 1);
    setMonth(date);
  }

  return (
    <div className="maintenanceDateInput" lang="en-GB"
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={event => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          setOpen(false);
          toggle.current?.focus();
        }
      }}>
      <input ref={input} id="maintenance-ends-at" type="text" required value={value} disabled={disabled}
        placeholder="dd/mm/yyyy HH:mm" maxLength={16} autoComplete="off"
        pattern="[0-9]{2}/[0-9]{2}/[0-9]{4} [0-9]{2}:[0-9]{2}"
        title="Use dd/mm/yyyy HH:mm with a 24-hour time."
        onChange={event => onChange(event.target.value)} aria-describedby="maintenance-timezone" />
      <button ref={toggle} type="button" className="ghostButton" disabled={disabled}
        aria-label="Choose expected end date" aria-expanded={open && !disabled} aria-controls="maintenance-calendar"
        onClick={() => {
          if (!open) {
            const date = selected ?? new Date();
            date.setDate(1);
            date.setHours(12, 0, 0, 0);
            setMonth(date);
          }
          setOpen(!open);
        }}><CalendarDays size={18} aria-hidden="true" /></button>
      {open && !disabled ? (
        <div id="maintenance-calendar" className="maintenanceCalendar" role="group" aria-label="Choose expected end date">
          <div className="maintenanceCalendarHeader">
            <button type="button" className="ghostButton" aria-label="Previous month" disabled={year === 1 && monthIndex === 0} onClick={() => moveMonth(-1)}><ChevronLeft size={16} aria-hidden="true" /></button>
            <strong aria-live="polite">{new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric" }).format(month)}</strong>
            <button type="button" className="ghostButton" aria-label="Next month" disabled={year === 9999 && monthIndex === 11} onClick={() => moveMonth(1)}><ChevronRight size={16} aria-hidden="true" /></button>
          </div>
          <div className="maintenanceCalendarDays">
            {["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"].map(day => <span key={day} aria-hidden="true">{day}</span>)}
            {Array.from({ length: offset }, (_, index) => <span key={`empty-${index}`} aria-hidden="true" />)}
            {Array.from({ length: days }, (_, index) => {
              const day = index + 1;
              const label = `${String(day).padStart(2, "0")}/${String(monthIndex + 1).padStart(2, "0")}/${String(year).padStart(4, "0")}`;
              const active = selected?.getFullYear() === year && selected.getMonth() === monthIndex && selected.getDate() === day;
              return <button key={day} type="button" aria-label={label} aria-pressed={active} onClick={() => chooseDay(day)}>{day}</button>;
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
