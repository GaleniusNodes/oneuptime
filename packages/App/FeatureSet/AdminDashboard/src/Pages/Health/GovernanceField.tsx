import FieldLabel from "Common/UI/Components/Forms/Fields/FieldLabel";
import React, { FunctionComponent, ReactElement } from "react";

/*
 * One labelled control on the Governance pages and the read-only query
 * card: the shared FieldLabel (English title and help, looked up; the
 * "(Optional)" mark where it is not required) above the control, which
 * draws its own error with FieldError.
 */
// The id of a field's help line, for its control's aria-describedby.
export const governanceDescriptionId: (inputId: string) => string = (
  inputId: string,
): string => {
  return `${inputId}-description`;
};

export interface ComponentProps {
  title: string;
  inputId: string;
  description?: string | undefined;
  required?: boolean | undefined;
  className?: string | undefined;
  children: ReactElement;
}

const GovernanceField: FunctionComponent<ComponentProps> = (
  props: ComponentProps,
): ReactElement => {
  return (
    <div className={`min-w-0 ${props.className || ""}`}>
      <FieldLabel
        title={props.title}
        htmlFor={props.inputId}
        required={props.required}
        description={props.description}
        descriptionId={
          props.description ? governanceDescriptionId(props.inputId) : undefined
        }
      />
      {props.children}
    </div>
  );
};

export default GovernanceField;
