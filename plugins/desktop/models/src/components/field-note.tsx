// What stands below a form field: its error, or else its description.

import { FieldDescription, FieldError } from "@sokami/ui-desktop/components/field";
import { CircleAlert } from "lucide-react";

export interface FieldNoteProps {
  /** The `id` the control points at with `aria-describedby`. */
  id: string;
  /** The field's error, already in the user's language; it takes the place of the description. */
  error: string | undefined;
  description?: string;
}

/** Renders nothing when the field has neither. */
export function FieldNote({ id, error, description }: FieldNoteProps) {
  if (error !== undefined) {
    return (
      <FieldError id={id} className="flex items-start gap-1 text-xs">
        <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />
        <span>{error}</span>
      </FieldError>
    );
  }
  return description === undefined ? null : (
    <FieldDescription id={id} className="text-xs">
      {description}
    </FieldDescription>
  );
}
