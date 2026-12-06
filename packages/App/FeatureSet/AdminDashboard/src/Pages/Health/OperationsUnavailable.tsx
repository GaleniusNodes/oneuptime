import {
  CommunityOperationsCopy,
  OPERATIONS_UNAVAILABLE_TEST_ID,
} from "./CommunityOperationsCopy";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import React, { FunctionComponent, ReactElement } from "react";

/*
 * What Live Checks and Diagnostic Queries show on an Enterprise or Cloud
 * server, where the menu does not list them: an address someone kept still
 * opens a page that says where to look, not a console whose every request
 * the server refuses.
 */
const OperationsUnavailable: FunctionComponent = (): ReactElement => {
  return (
    <Alert
      type={AlertType.INFO}
      strongTitle={CommunityOperationsCopy.unavailableTitle}
      title={CommunityOperationsCopy.unavailableDescription}
      dataTestId={OPERATIONS_UNAVAILABLE_TEST_ID}
    />
  );
};

export default OperationsUnavailable;
