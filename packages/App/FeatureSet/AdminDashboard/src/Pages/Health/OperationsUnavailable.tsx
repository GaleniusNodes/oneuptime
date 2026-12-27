import {
  CommunityOperationsCopy,
  OPERATIONS_UNAVAILABLE_TEST_ID,
} from "./CommunityOperationsCopy";
import IconProp from "Common/Types/Icon/IconProp";
import EmptyState from "Common/UI/Components/EmptyState/EmptyState";
import React, { FunctionComponent, ReactElement } from "react";

/*
 * What Live Checks and Diagnostic Queries show on an Enterprise or Cloud
 * server, where the menu does not list them: an address someone kept still
 * opens a page that says where to look, not a console whose every request
 * the server refuses. Drawn as the page's empty state, as the Enterprise
 * Licenses screens say they are not on this edition: it is the whole page
 * there, not an info banner over one (NoAlwaysOnInfoBannersGuard).
 */
export interface ComponentProps {
  // What the page is part of: English, looked up. Live Checks' words by default.
  description?: string | undefined;
}

const OperationsUnavailable: FunctionComponent<ComponentProps> = (
  props: ComponentProps,
): ReactElement => {
  return (
    <div data-testid={OPERATIONS_UNAVAILABLE_TEST_ID}>
      <EmptyState
        id="community-operations-not-available"
        icon={IconProp.Lock}
        title={CommunityOperationsCopy.unavailableTitle}
        description={
          props.description || CommunityOperationsCopy.unavailableDescription
        }
      />
    </div>
  );
};

export default OperationsUnavailable;
