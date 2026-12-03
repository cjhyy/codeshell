require "xcodeproj"
require "rexml/document"
project_path="CodeShell.xcodeproj"
project=Xcodeproj::Project.open(project_path)
app=project.targets.find{|x| x.name=="CodeShell"}
name="ReviewUITests"
group=project.main_group.new_group(name, name)
target=project.new_target(:ui_test_bundle, name, :ios, app.build_configurations.first.build_settings.fetch("IPHONEOS_DEPLOYMENT_TARGET","16.4"))
target.add_dependency(app)
target.source_build_phase.add_file_reference(group.new_file("review.swift"))
target.resources_build_phase.add_file_reference(group.new_file("pair.txt"))
target.build_configurations.each do |cfg|
  cfg.build_settings.merge!({"PRODUCT_NAME"=>name,"PRODUCT_MODULE_NAME"=>name,"WRAPPER_EXTENSION"=>"xctest","GENERATE_INFOPLIST_FILE"=>"YES", "PRODUCT_BUNDLE_IDENTIFIER"=>"com.cjhyy.codeshell.reviewtests","TEST_TARGET_NAME"=>"CodeShell","TARGETED_DEVICE_FAMILY"=>"1,2","SWIFT_VERSION"=>"5.0"})
end
project.save
scheme_path="#{project_path}/xcshareddata/xcschemes/CodeShell.xcscheme"
doc=REXML::Document.new(File.read(scheme_path))
ta=doc.root.elements["TestAction"]
ta.attributes["buildConfiguration"]="Release"
tests=ta.elements["Testables"] || ta.add_element("Testables")
ref=tests.add_element("TestableReference",{"skipped"=>"NO","parallelizable"=>"NO"})
ref.add_element("BuildableReference",{"BuildableIdentifier"=>"primary","BlueprintIdentifier"=>target.uuid,"BuildableName"=>name+".xctest","BlueprintName"=>name,"ReferencedContainer"=>"container:"+project_path})
File.open(scheme_path,"w"){|f|doc.write(f)}
