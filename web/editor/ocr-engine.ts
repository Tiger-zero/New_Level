// Terminating this worker also stops the child worker while WASM initializes.
import { createWorker, OEM } from 'tesseract.js'

const local='/assets/ocr/'
self.onmessage=async ({data:png})=>{
  const fail=()=>self.postMessage({error:true})
  try {
    const worker=await createWorker('chi_sim+eng',OEM.LSTM_ONLY,{
      workerPath:local+'worker.min.js',
      corePath:local+'tesseract-core-lstm.wasm.js',
      langPath:local,
      workerBlobURL:false,
      cacheMethod:'none',
      logger:({status,progress})=>{
        if(status==='recognizing text') self.postMessage({progress:Math.floor(progress*100)})
      },
      errorHandler: fail,
    })
    const {data}=await worker.recognize(png)
    self.postMessage({text:data.text.trim()})
  } catch {
    fail()
  }
}
