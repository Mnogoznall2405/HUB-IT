# Model hashes

Only hashes and provenance are committed; model binaries stay outside git.

## Downloaded ONNX probe models

| Model | Size bytes | SHA256 | Source |
|---|---:|---|---|
| PP-OCRv5_mobile_det.onnx | 4826518 | A431985659DC921974177A95ADCFBB90FD9E51989A5E04D70D0B75F597B6E61D | https://huggingface.co/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/main/inference.onnx |
| cyrillic_PP-OCRv5_mobile_rec.onnx | 8048799 | 5371EE1DDAA7983CC62D0818D99E982B6804638C85E4F960D59A574094E172E5 | https://huggingface.co/PaddlePaddle/cyrillic_PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx |
| PP-LCNet_x0_25_textline_ori.onnx | 1019454 | 94A6A0A0425F2B5F08B5DF72086F2D72ABE40F1D22F6D12D2CD83674F11F2FF3 | https://huggingface.co/PaddlePaddle/PP-LCNet_x0_25_textline_ori_onnx/resolve/main/inference.onnx |
| cyrillic_PP-OCRv5_mobile_rec.inference.yml | 6991 | 5C76CC91FA98410178A09F498DB10050D0EC1634A660053D3005AB7BE581F501 | same recognition repository |

PaddleSharp benchmark used embedded `Sdcb.PaddleOCR.Models.Local` / `LocalV5` 3.3.1 models, not these loose ONNX files. Embedded model hashes must be extracted from package resources in a follow-up audit if PaddleSharp remains a candidate.
