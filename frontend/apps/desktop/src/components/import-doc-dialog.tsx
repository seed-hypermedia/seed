import {HMResourceVisibility} from '@seed-hypermedia/client/hm-types'
import {Button} from '@shm/ui/button'
import {Text} from '@shm/ui/text'
import {useAppDialog} from '@shm/ui/universal-dialog'

export type ImportedDocument = {
  markdownContent?: string
  latexContent?: string
  title: string
  directoryPath: string
}

export function useImportConfirmDialog(onClose?: () => void) {
  return useAppDialog(ImportConfirmDialog, {isAlert: true, onClose})
}

function ImportConfirmDialog({
  onClose,
  input,
}: {
  onClose: () => void
  input: {
    documents: ImportedDocument[]
    documentCount: number
    docMap: Map<string, {name: string; path: string}>
    onSuccess: (
      documents: ImportedDocument[],
      docMap: Map<string, {name: string; path: string}>,
      visibility: HMResourceVisibility,
    ) => Promise<void>
  }
}) {
  const {documents, documentCount, docMap, onSuccess} = input

  return (
    <div className="flex flex-col gap-4 rounded-md p-4">
      <Text className="text-lg font-semibold">
        <Text weight="bold">{`${documentCount} documents found.`}</Text>
      </Text>
      <Text className="text-muted-foreground text-sm">
        <Text>Do you want to continue with the import?</Text>
      </Text>
      <div className="flex flex-col gap-3 p-4">
        <div className="flex justify-end gap-3">
          <Button
            onClick={() => {
              onClose()
            }}
            variant="ghost"
          >
            Cancel
          </Button>
          <Button
            variant="default"
            onClick={() => {
              onSuccess(documents, docMap, 'DEFAULT')
              onClose()
            }}
          >
            Continue Import
          </Button>
        </div>
      </div>
    </div>
  )
}
