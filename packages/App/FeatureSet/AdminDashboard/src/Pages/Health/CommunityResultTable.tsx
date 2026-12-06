import {
  CommunityQueryCell,
  CommunityTableResult,
  communityCellText,
} from "./CommunityOperationsAnswer";
import TableEmptyValue from "Common/UI/Components/Table/TableEmptyValue";
import { Translator } from "Common/UI/Utils/TranslateTemplate";
import useTranslator from "Common/UI/Utils/UseTranslator";
import React, { FunctionComponent, ReactElement } from "react";

/*
 * A table the Community operations API answered - a curated diagnostic's
 * result, the audit history, a read-only statement's result - drawn the
 * same way on every page: the server's columns and cells as they came, in
 * monospace, a quiet dash for null, scrolling inside its own frame so a
 * wide answer never widens the page.
 */

// Hands the browser a CSV file to save.
export const downloadCsvText: (content: string, filename: string) => void = (
  content: string,
  filename: string,
): void => {
  const blob: Blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
  const url: string = window.URL.createObjectURL(blob);
  const anchor: HTMLAnchorElement = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.URL.revokeObjectURL(url);
};

export interface ComponentProps {
  result: CommunityTableResult;
  // What an answer with no rows says: English, looked up.
  emptyText: string;
}

const CommunityResultTable: FunctionComponent<ComponentProps> = (
  props: ComponentProps,
): ReactElement => {
  const translator: Translator = useTranslator();
  const { columns, rows } = props.result;

  if (columns.length === 0 || rows.length === 0) {
    return (
      <p className="py-6 text-center text-sm text-gray-500">
        {translator.translateText(props.emptyText)}
      </p>
    );
  }

  return (
    <div className="max-h-[32rem] overflow-auto rounded-lg border border-gray-200">
      <table className="min-w-full divide-y divide-gray-200 text-sm">
        <thead className="sticky top-0 bg-gray-50">
          <tr>
            {columns.map((column: string, index: number): ReactElement => {
              return (
                <th
                  key={index}
                  scope="col"
                  className="whitespace-nowrap px-3 py-2 text-start font-mono text-xs font-semibold text-gray-700"
                >
                  {column}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 bg-white">
          {rows.map(
            (
              row: Array<CommunityQueryCell>,
              rowIndex: number,
            ): ReactElement => {
              return (
                <tr key={rowIndex}>
                  {columns.map(
                    (_column: string, cellIndex: number): ReactElement => {
                      const cell: CommunityQueryCell =
                        row[cellIndex] === undefined ? null : row[cellIndex]!;

                      return (
                        <td
                          key={cellIndex}
                          dir="auto"
                          className="max-w-md whitespace-pre-wrap break-words px-3 py-2 align-top font-mono text-xs text-gray-800"
                        >
                          {cell === null ? (
                            <TableEmptyValue isSmall={true} />
                          ) : (
                            communityCellText(cell)
                          )}
                        </td>
                      );
                    },
                  )}
                </tr>
              );
            },
          )}
        </tbody>
      </table>
    </div>
  );
};

export default CommunityResultTable;
