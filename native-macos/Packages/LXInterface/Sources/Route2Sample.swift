// A08 golden-fixtures.json 的非空搜索向量，按 JSON.stringify 的完整 UTF-8 输出核对。
enum Route2Sample {
    static let input = [
        #"[{"kind":"search","body":{"code":0,"music.search.SearchCgiService":{"code":0,"data":{"body":{"song":{"list":[{"id":71001,"#,
        #""mid":"S01","title":"测量点","name":"测量点（合成版）","title_extra":"合成版","subtitle":"样本甲","album":{"mid":"A01","name":"合成专辑"},"#,
        #""interval":185,"singer":[{"name":"甲&amp;乙","mid":"P01"},{},{"name":"丙","mid":"P02"}],"file":{"media_mid":"M01","#,
        #""size_128mp3":3194880,"size_320mp3":8388608,"size_flac":20000000,"size_hires":40000000}},{"id":71002,"mid":"S02","#,
        #""title":"测量点","interval":0,"album":{"mid":"A02","name":"空"},"singer":[{"name":"甲","mid":"P01"}],"file":{"media_mid":"M02","#,
        #""size_128mp3":8192,"size_320mp3":0,"size_flac":0,"size_hires":0}},{"id":71003,"mid":"S03","title":"缺字段","#,
        #""file":{"media_mid":"M03","size_128mp3":0}},{"title":"缺少文件"},{"file":{}}]}},"meta":{"sum":"5"}}}}}]"#,
    ].joined()

    static let expected = [
        #"[{"total":5,"list":[{"singer":"甲&乙、丙","name":"测量点","edition":"合成版","versionHints":["测量点（合成版）","样本甲"],"#,
        #""recordingBytes":{"hq":8388608,"lossless":[20000000,40000000]},"albumName":"合成专辑","albumId":"A01","source":"tx","#,
        #""interval":"03:05","songId":71001,"albumMid":"A01","strMediaMid":"M01","songmid":"S01","#,
        #""img":"https://y.gtimg.cn/music/photo_new/T002R500x500M000A01.jpg","types":[{"type":"128k","size":"3.05 MiB"},{"type":"320k","#,
        #""size":"8.00 MiB"},{"type":"flac","size":"19.07 MiB"},{"type":"flac24bit","size":"38.15 MiB"}],"#,
        #""_types":{"128k":{"size":"3.05 MiB"},"320k":{"size":"8.00 MiB"},"flac":{"size":"19.07 MiB"},"#,
        #""flac24bit":{"size":"38.15 MiB"}},"typeUrl":{}},{"singer":"甲","name":"测量点","versionHints":[null,null],"#,
        #""recordingBytes":{"hq":0,"lossless":[0,0]},"albumName":"空","albumId":"A02","source":"tx","interval":null,"songId":71002,"#,
        #""albumMid":"A02","strMediaMid":"M02","songmid":"S02","img":"https://y.gtimg.cn/music/photo_new/T002R500x500M000A02.jpg","#,
        #""types":[{"type":"128k","size":"8.00 KiB"}],"_types":{"128k":{"size":"8.00 KiB"}},"typeUrl":{}},{"singer":"","name":"缺字段","#,
        #""versionHints":[null,null],"recordingBytes":{"lossless":[null,null]},"albumName":"","albumId":"","source":"tx","#,
        #""interval":null,"songId":71003,"albumMid":"","strMediaMid":"M03","songmid":"S03","img":"","types":[{"type":"320k","#,
        #""size":"0 B"},{"type":"flac","size":"0 B"},{"type":"flac24bit","size":"0 B"}],"_types":{"320k":{"size":"0 B"},"#,
        #""flac":{"size":"0 B"},"flac24bit":{"size":"0 B"}},"typeUrl":{}}]}]"#,
    ].joined()
}
