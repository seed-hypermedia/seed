import {DAEMON_FILE_UPLOAD_URL, MAX_FILE_SIZE_B, MAX_FILE_SIZE_MB} from '@shm/shared/constants'
import {toast} from '@shm/ui/toast'
type FileType = {
  id: string
  props: {
    url: string
    name: string
    size: string
  }
  children: []
  content: []
  type: string
}

export async function handleDragMedia(file: File) {
  if (file.size > MAX_FILE_SIZE_B) {
    toast.error(`The size of ${file.name} exceeds ${MAX_FILE_SIZE_MB} MB.`)
    return null
  }

  const formData = new FormData()
  formData.append('file', file)

  try {
    const response = await fetch(DAEMON_FILE_UPLOAD_URL, {
      method: 'POST',
      body: formData,
    })
    if (!response.ok) {
      throw new Error(`File upload failed (${response.status}): ${await response.text()}`)
    }
    const data = await response.text()
    return {
      url: data ? `ipfs://${data}` : '',
      name: file.name,
      size: file.size.toString(),
    } as FileType['props']
  } catch (error) {
    // @ts-expect-error
    console.log(error.message)
    toast.error('Failed to upload file.')
  }
}
